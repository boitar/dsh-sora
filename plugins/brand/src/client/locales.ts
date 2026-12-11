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
    'about.versionValue': 'v0.2.1',
    'about.upstreamLabel': '上游基线',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': '桌面运行时',
    'about.shellValue': 'egoist/mygo (纯 Go 零 CGO 系统 WebView) + Node 24',
    'about.authorLabel': '作者',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': '开源许可',
    'about.licenseValue': 'MIT License',
    'about.feedbackLabel': '问题反馈',
    'about.highlightsTitle': 'v0.2.1 主要特性与更新亮点',
    'about.highlight.1': '两层 Cordis 配置架构与旧版平滑迁移：模型设置 UI 支持自由增删改模型零锁死报错，旧版单模型配置启动自动无损升级继承完整预置列表。',
    'about.highlight.2': '左侧栏导航管理与断线微折角折叠：新增「设置 › 左侧栏导航」支持含「插件」在内的全入口置顶、自定义排序与实时热同步，侧栏支持「断线微折角」一键折叠与「更多」菜单常显图钉/右键置顶。',
    'about.highlight.3': '极简外观与纯离线自定义背景图：10 套纯 CSS WCAG 主题 + 4 色 OKLab 调色板，新增本地图片背景（透明度/模糊/遮罩调节、ETag 缓存与亮暗高对比保障）。',
    'about.highlight.4': '全平台品牌标题统一与版本说明：Web 文档标题与 macOS/Windows 原生窗口标题实时同步，通用设置清晰展示「当前 DSH 版本」。',
    'about.highlight.5': '会话导入 P0 修复与 3-Tab 扩展：修复目录选择器崩溃并引入 4 层自动探测（含 Windows 固定盘符扫描），新增「Skill 导入」与「MCP 导入」（自动脱敏密钥并默认安全隔离）。',
    'about.highlight.6': 'Artifact 工件增强与完整离线生态：修复 writing-artifacts 技能与提示词竞态、明确 Artifact 与 dsh-ui 分工、移除外部字体依赖并升级对话预览卡片，持续集成 T3 任务侧栏与 10 款离线 Skill。',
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
    'about.versionValue': 'v0.2.1',
    'about.upstreamLabel': 'Upstream Baseline',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': 'Desktop Runtime',
    'about.shellValue': 'egoist/mygo (Pure-Go Zero-CGO System WebView) + Node 24',
    'about.authorLabel': 'Author',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': 'License',
    'about.licenseValue': 'MIT License',
    'about.feedbackLabel': 'Feedback',
    'about.highlightsTitle': 'v0.2.1 Highlights & Release Notes',
    'about.highlight.1': 'Two-layer Cordis configuration & seamless legacy migration: edit, add, and save models freely in Model Settings without patch-lock errors while legacy profiles automatically inherit updated model presets.',
    'about.highlight.2': 'Sidebar Navigation settings & Whisper Chevron Line collapse: pin/unpin any entry (including Plugins), reorder with live sync and persistence, collapse top navigation in one click, and pin directly from More menu.',
    'about.highlight.3': 'Streamlined Appearance & offline custom background image: 10 pure-CSS WCAG themes, live 4-color OKLab editor, and local background images with opacity/blur/surface scrim controls and ETag caching.',
    'about.highlight.4': 'Unified cross-platform brand titles & clear version copy: synchronized document and native macOS/Windows window titles plus clarified "Current DSH Version" labeling in General Settings.',
    'about.highlight.5': 'Session Importer P0 fix & 3-Tab Skill/MCP import: crash-free directory picker with 4-layer auto-discovery (including Windows fixed drives), plus Skill and sanitized security-first MCP import tabs.',
    'about.highlight.6': 'Hardened Artifacts & offline ecosystem: race-free writing-artifacts skill/prompt registration, explicit Artifact vs dsh-ui division, offline font stacks, upgraded preview cards, T3 task sidebar, and 10 offline skills.',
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

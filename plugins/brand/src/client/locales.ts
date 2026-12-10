/**
 * Bilingual (zh / en) UI copy for `@dsh-mygo/dsh-brand` About settings page.
 * Strictly zero bare text literals allowed.
 * @module @dsh-mygo/dsh-brand/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const BRAND_ABOUT_MESSAGES = {
  zh: {
    'about.nav': '关于',
    'about.subtitle': '零遥测、纯本地环回的跨平台 AI 编程工作台桌面发行版',
    'about.versionLabel': '发行版本',
    'about.versionValue': 'v0.2.0',
    'about.upstreamLabel': '上游基线',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': '桌面运行时',
    'about.shellValue': 'egoist/mygo (纯 Go 零 CGO 系统 WebView) + Node 24',
    'about.authorLabel': '作者',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': '开源许可',
    'about.licenseValue': 'MIT License',
    'about.highlightsTitle': 'v0.2.0 主要特性与更新亮点',
    'about.highlight.1': '极简视觉与 4 色 OKLab 实时调色板：10 套 WCAG 纯 CSS 亮/暗主题，零外联、零图片负担，实时联动原生标题栏。',
    'about.highlight.2': 'T3 状态任务侧栏双模式：默认任务状态流（待回复 / 进行中 / 已收尾 / 暂缓），支持一键切换传统项目分组、5s 撤销收尾、项目筛选与 ⌘K 搜索。',
    'about.highlight.3': '7 源本地只读会话导入（Pi / Pi Desktop / OMP / OpenCode / Claude Code / Codex / DSH），精确归属工作区并支持 SHA-256 幂等去重与增量追加。',
    'about.highlight.4': 'Artifact 工件与可视化幻灯片编辑器（支持纯前端 .pptx 导出与版本历史）+ Sandboxed Auto 模型分级审批（第 4 档权限预设）。',
    'about.highlight.5': '输入框 Tab 幽灵字预测与草稿续写（Alt+Down 切候选）+ 对话/文件同步时光倒流、长文本自动落盘引用与划词批注/只读旁问（fail-closed 鉴权加固）。',
    'about.highlight.6': 'Go 壳原生挂载 10 款 MIT/Apache-2.0 离线 Skill（含纯 Node 24 零 Python 检索版 ui-ux-pro-max、impeccable、apple-hig、superpowers 与安全审计）及纯离线长期记忆/自动续跑。',
  },
  en: {
    'about.nav': 'About',
    'about.subtitle': 'Zero-telemetry, loopback-only cross-platform AI coding workspace desktop distribution',
    'about.versionLabel': 'Release Version',
    'about.versionValue': 'v0.2.0',
    'about.upstreamLabel': 'Upstream Baseline',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': 'Desktop Runtime',
    'about.shellValue': 'egoist/mygo (Pure-Go Zero-CGO System WebView) + Node 24',
    'about.authorLabel': 'Author',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': 'License',
    'about.licenseValue': 'MIT License',
    'about.highlightsTitle': 'v0.2.0 Highlights & Release Notes',
    'about.highlight.1': 'Minimalist visual shell with 10 WCAG pure-CSS themes and a live 4-color OKLab palette editor with instant native titlebar synchronization.',
    'about.highlight.2': 'Dual-mode T3 task-status sidebar (needs-attention, running, done with 5s Undo, snooze presets, project filter, ⌘K search, and one-click toggle to classic workspace grouping).',
    'about.highlight.3': '7-source read-only local session importer (Pi, Pi Desktop, OMP, OpenCode, Claude Code, Codex, DSH) with accurate workspace attribution and SHA-256 deduplication.',
    'about.highlight.4': 'Split-pane HTML Artifacts & visual slide deck editor (client-side .pptx export & version history) plus Sandboxed Auto model-assisted permission preset.',
    'about.highlight.5': 'Composer Tab ghost-text predictions (Alt+Down candidate cycling), synchronized conversation/workspace rewind, large-paste auto-save chips, and hardened fail-closed selection annotations.',
    'about.highlight.6': 'Native Go-shell DSH_BUNDLED_SKILL_DIR mounting 10 offline MIT/Apache-2.0 skills (including zero-Python Node 24 ui-ux-pro-max, impeccable, apple-hig, superpowers, and security review) alongside offline long-term memory and auto-resume.',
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

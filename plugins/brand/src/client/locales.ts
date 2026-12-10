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
    'about.versionValue': 'v0.1.0',
    'about.upstreamLabel': '上游基线',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': '桌面运行时',
    'about.shellValue': 'egoist/mygo (纯 Go 零 CGO 系统 WebView) + Node 24',
    'about.authorLabel': '作者',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': '开源许可',
    'about.licenseValue': 'MIT License',
    'about.highlightsTitle': '主要特性与更新内容',
    'about.highlight.1': '轻量零 CGO 系统 WebView 桌面壳（WKWebView / WebView2），内置远程桌面软件渲染自动检测与自适应标题栏变色。',
    'about.highlight.2': '纯本地环回与零遥测基线，免公网账号登录，开箱即用的单步网关探测与安全凭据引导。',
    'about.highlight.3': '内置 8 套开源推理网关兼容预设与请求体参数精准适配（思考切档 / chat_template_kwargs / 自动压缩防截断）。',
    'about.highlight.4': '内置 6 源本地只读会话导入（Pi / Pi Desktop / OpenCode / Claude Code / Codex / DSH），支持 SHA-256 幂等去重与增量追加。',
    'about.highlight.5': '纯离线 10 套轻量 CSS 配色与本地精选皮肤包，彻底屏蔽在线工坊外联，切换即刻同步原生标题栏。',
    'about.highlight.6': '深度集成纯离线长期记忆（dsh-mneme）、规则化自动续跑（dsh-continue）、GenUI、增强侧栏、基础能力面板与 Forge Worktree 协作。',
  },
  en: {
    'about.nav': 'About',
    'about.subtitle': 'Zero-telemetry, loopback-only cross-platform AI coding workspace desktop distribution',
    'about.versionLabel': 'Release Version',
    'about.versionValue': 'v0.1.0',
    'about.upstreamLabel': 'Upstream Baseline',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': 'Desktop Runtime',
    'about.shellValue': 'egoist/mygo (Pure-Go Zero-CGO System WebView) + Node 24',
    'about.authorLabel': 'Author',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': 'License',
    'about.licenseValue': 'MIT License',
    'about.highlightsTitle': 'Highlights & Release Notes',
    'about.highlight.1': 'Lightweight zero-CGO native WebView desktop shell (WKWebView / WebView2) with RDP software-rendering detection and synced titlebar colors.',
    'about.highlight.2': 'Strict loopback-only, zero-telemetry baseline with account-free single-step gateway compatibility probe and secure local credential onboarding.',
    'about.highlight.3': '8 built-in inference gateway compatibility presets with surgical request-body patching (reasoning effort mapping & anti-truncation compaction).',
    'about.highlight.4': 'Built-in 6-source read-only local session importer (Pi, Pi Desktop, OpenCode, Claude Code, Codex, DSH) with SHA-256 deduplication and incremental append.',
    'about.highlight.5': '100% offline 10 CSS-token color themes plus curated local skin bundles with instant native titlebar theme-color synchronization.',
    'about.highlight.6': 'Integrated offline long-term memory (dsh-mneme), rule-based auto-resume (dsh-continue), GenUI, enhanced sidebar, basics panel, and Forge Worktree.',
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

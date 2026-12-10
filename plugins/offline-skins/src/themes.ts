/**
 * Ten decoupled, pure CSS-token lightweight color themes (<50 KB total).
 *
 * Inspired by MIT-licensed `orxz/deepseek-harness-themes`, cleanly authored
 * with zero dependency on removed `@deepseek-ai/dsh-client-runtime`.
 * @module @dsh-mygo/dsh-offline-skins/themes
 */

export type ThemeAppearance = 'dark' | 'light'

export interface BuiltinThemeDefinition {
  readonly id: string
  readonly nameZh: string
  readonly nameEn: string
  readonly appearance: ThemeAppearance
  /** Primary background hex color synced to `<meta name="theme-color">`. */
  readonly themeColor: string
  readonly tokens: Readonly<{
    bg: string
    bgElevated: string
    surface: string
    fg: string
    fgMuted: string
    accent: string
    accentFg: string
    border: string
    codeBg: string
  }>
}

export const BUILTIN_THEMES: readonly BuiltinThemeDefinition[] = [
  {
    id: 'catppuccin-mocha',
    nameZh: 'Catppuccin Mocha（暗色）',
    nameEn: 'Catppuccin Mocha',
    appearance: 'dark',
    themeColor: '#1e1e2e',
    tokens: {
      bg: '#1e1e2e',
      bgElevated: '#181825',
      surface: '#313244',
      fg: '#cdd6f4',
      fgMuted: '#a6adc8',
      accent: '#89b4fa',
      accentFg: '#11111b',
      border: '#45475a',
      codeBg: '#11111b',
    },
  },
  {
    id: 'catppuccin-latte',
    nameZh: 'Catppuccin Latte（亮色）',
    nameEn: 'Catppuccin Latte',
    appearance: 'light',
    themeColor: '#eff1f5',
    tokens: {
      bg: '#eff1f5',
      bgElevated: '#e6e9ef',
      surface: '#ccd0da',
      fg: '#4c4f69',
      fgMuted: '#6c6f85',
      accent: '#1e66f5',
      accentFg: '#ffffff',
      border: '#bcc0cc',
      codeBg: '#dce0e8',
    },
  },
  {
    id: 'dracula',
    nameZh: 'Dracula（暗色）',
    nameEn: 'Dracula',
    appearance: 'dark',
    themeColor: '#282a36',
    tokens: {
      bg: '#282a36',
      bgElevated: '#21222c',
      surface: '#343746',
      fg: '#f8f8f2',
      fgMuted: '#6272a4',
      accent: '#bd93f9',
      accentFg: '#191a21',
      border: '#44475a',
      codeBg: '#1e1f29',
    },
  },
  {
    id: 'tokyo-night',
    nameZh: 'Tokyo Night（暗色）',
    nameEn: 'Tokyo Night',
    appearance: 'dark',
    themeColor: '#1a1b26',
    tokens: {
      bg: '#1a1b26',
      bgElevated: '#16161e',
      surface: '#24283b',
      fg: '#c0caf5',
      fgMuted: '#9aa5ce',
      accent: '#7aa2f7',
      accentFg: '#15161e',
      border: '#3b4261',
      codeBg: '#15161e',
    },
  },
  {
    id: 'nord',
    nameZh: 'Nord（极地暗色）',
    nameEn: 'Nord',
    appearance: 'dark',
    themeColor: '#2e3440',
    tokens: {
      bg: '#2e3440',
      bgElevated: '#272c36',
      surface: '#3b4252',
      fg: '#eceff4',
      fgMuted: '#d8dee9',
      accent: '#88c0d0',
      accentFg: '#2e3440',
      border: '#4c566a',
      codeBg: '#242933',
    },
  },
  {
    id: 'gruvbox-dark',
    nameZh: 'Gruvbox Dark（暖暗色）',
    nameEn: 'Gruvbox Dark',
    appearance: 'dark',
    themeColor: '#282828',
    tokens: {
      bg: '#282828',
      bgElevated: '#1d2021',
      surface: '#3c3836',
      fg: '#ebdbb2',
      fgMuted: '#bdae93',
      accent: '#fabd2f',
      accentFg: '#1d2021',
      border: '#504945',
      codeBg: '#1d2021',
    },
  },
  {
    id: 'one-dark',
    nameZh: 'One Dark（经典暗色）',
    nameEn: 'One Dark',
    appearance: 'dark',
    themeColor: '#282c34',
    tokens: {
      bg: '#282c34',
      bgElevated: '#21252b',
      surface: '#2c313c',
      fg: '#abb2bf',
      fgMuted: '#7f848e',
      accent: '#61afef',
      accentFg: '#1e222a',
      border: '#3e4451',
      codeBg: '#1e222a',
    },
  },
  {
    id: 'solarized-light',
    nameZh: 'Solarized Light（护眼亮色）',
    nameEn: 'Solarized Light',
    appearance: 'light',
    themeColor: '#fdf6e3',
    tokens: {
      bg: '#fdf6e3',
      bgElevated: '#eee8d5',
      surface: '#e4ddc8',
      fg: '#586e75',
      fgMuted: '#839496',
      accent: '#268bd2',
      accentFg: '#fdf6e3',
      border: '#d6ceb8',
      codeBg: '#eee8d5',
    },
  },
  {
    id: 'oled-black',
    nameZh: 'OLED 纯黑（省电）',
    nameEn: 'OLED Black',
    appearance: 'dark',
    themeColor: '#000000',
    tokens: {
      bg: '#000000',
      bgElevated: '#0a0a0c',
      surface: '#141418',
      fg: '#f3f4f6',
      fgMuted: '#9ca3af',
      accent: '#38bdf8',
      accentFg: '#000000',
      border: '#27272a',
      codeBg: '#09090b',
    },
  },
  {
    id: 'rose-pine',
    nameZh: 'Rosé Pine（玫瑰松暗色）',
    nameEn: 'Rose Pine',
    appearance: 'dark',
    themeColor: '#191724',
    tokens: {
      bg: '#191724',
      bgElevated: '#1f1d2e',
      surface: '#26233a',
      fg: '#e0def4',
      fgMuted: '#908caa',
      accent: '#ebbcba',
      accentFg: '#191724',
      border: '#403d52',
      codeBg: '#14121d',
    },
  },
] as const

export function findBuiltinTheme(id: string): BuiltinThemeDefinition | undefined {
  return BUILTIN_THEMES.find((t) => t.id === id)
}

/** Generate scoped CSS custom properties for one lightweight built-in theme. */
export function renderBuiltinThemeCss(theme: BuiltinThemeDefinition): string {
  const { tokens } = theme
  const hoverBg = `color-mix(in srgb, ${tokens.fg} 10%, transparent)`
  const activeBg = `color-mix(in srgb, ${tokens.fg} 16%, transparent)`
  const glassFill = `color-mix(in srgb, ${tokens.surface} 72%, transparent)`
  const glassHover = `color-mix(in srgb, ${tokens.surface} 92%, ${tokens.fg} 8%)`
  return [
    `:root[data-dsh-theme="${theme.id}"],`,
    `html[data-dsh-theme="${theme.id}"],`,
    `html[data-dsh-theme="${theme.id}"] body,`,
    `html[data-dsh-theme="${theme.id}"] body[data-ds-dark-theme],`,
    `html[data-dsh-theme="${theme.id}"][data-platform="darwin"] body,`,
    `html[data-dsh-theme="${theme.id}"][data-platform="darwin"] body[data-ds-dark-theme],`,
    `html[data-dsh-theme="${theme.id}"] body.light,`,
    `html[data-dsh-theme="${theme.id}"] body.dark {`,
    `  color-scheme: ${theme.appearance};`,
    `  --dsh-bg: ${tokens.bg};`,
    `  --dsh-bg-elevated: ${tokens.bgElevated};`,
    `  --dsh-surface: ${tokens.surface};`,
    `  --dsh-fg: ${tokens.fg};`,
    `  --dsh-fg-muted: ${tokens.fgMuted};`,
    `  --dsh-accent: ${tokens.accent};`,
    `  --dsh-accent-fg: ${tokens.accentFg};`,
    `  --dsh-border: ${tokens.border};`,
    `  --dsh-code-bg: ${tokens.codeBg};`,
    `  --dsw-alias-bg-base: ${tokens.bg};`,
    `  --dsw-alias-bg-layer-1: ${tokens.bgElevated};`,
    `  --dsw-alias-bg-layer-2: ${tokens.surface};`,
    `  --dsw-alias-bg-layer-3: ${tokens.codeBg};`,
    `  --dsw-alias-bg-module-platform: ${tokens.bgElevated};`,
    `  --dsw-alias-bg-overlay: ${tokens.surface};`,
    `  --dsw-alias-bg-document-preview: ${tokens.bgElevated};`,
    `  --dsw-alias-card-fill: ${tokens.bgElevated};`,
    `  --dsw-alias-card-fill-hover: ${tokens.surface};`,
    `  --dsw-alias-label-primary: ${tokens.fg};`,
    `  --dsw-alias-label-primary-dimmed: ${tokens.fg};`,
    `  --dsw-alias-label-primary-bluish: ${tokens.fg};`,
    `  --dsw-alias-label-secondary: ${tokens.fgMuted};`,
    `  --dsw-alias-label-tertiary: ${tokens.fgMuted};`,
    `  --dsw-alias-label-caption: ${tokens.fgMuted};`,
    `  --dsw-alias-menu-icon: ${tokens.fg};`,
    `  --dsw-alias-border-l1: ${tokens.border};`,
    `  --dsw-alias-border-l2: ${tokens.border};`,
    `  --dsw-alias-border-l2-darkmode-thin: ${tokens.border};`,
    `  --dsw-alias-border-l3: ${tokens.border};`,
    `  --dsw-alias-border-l4: ${tokens.border};`,
    `  --dsw-alias-brand-primary: ${tokens.accent};`,
    `  --dsw-alias-brand-text: ${tokens.accent};`,
    `  --dsw-alias-link: ${tokens.accent};`,
    `  --dsw-alias-button-elevated-fill: ${tokens.surface};`,
    `  --dsw-alias-button-floating-fill: ${tokens.surface};`,
    `  --dsw-alias-button-floating-hover: ${glassHover};`,
    `  --dsw-alias-button-primary-fill: ${tokens.accent};`,
    `  --dsw-alias-label-primary-foreground: ${tokens.accentFg};`,
    `  --dsw-alias-interactive-bg-hover: ${hoverBg};`,
    `  --dsw-alias-interactive-bg-hover-solid: ${tokens.surface};`,
    `  --dsw-alias-interactive-bg-active: ${activeBg};`,
    `  --dsw-alias-markdown-code-block: ${tokens.codeBg};`,
    `  --dsw-alias-markdown-code-block-banner: ${tokens.bgElevated};`,
    `  --dsw-alias-markdown-inline-code: ${tokens.codeBg};`,
    `  --dsw-specific-sidebar-fill: ${tokens.bgElevated};`,
    `  --dsw-specific-sidebar-tint: ${tokens.bgElevated};`,
    `  --dsw-specific-sidebar-glass-fill: ${glassFill};`,
    `  --dsw-specific-sidebar-glass-hover: ${glassHover};`,
    `  --dsw-specific-sidebar-nav-item-active: ${tokens.surface};`,
    `  --dsw-specific-sidebar-nav-item-active-accent: color-mix(in srgb, ${tokens.accent} 22%, ${tokens.surface});`,
    `  --dsw-specific-input-major: ${tokens.surface};`,
    `  --dsw-specific-selector: ${tokens.surface};`,
    `  --dsw-specific-menu: ${tokens.bgElevated};`,
    `  --dsw-menu-surface-fill: ${tokens.bgElevated};`,
    `  --dsw-specific-tip: ${tokens.surface};`,
    `  --dsw-specific-bubble: ${tokens.surface};`,
    `}`,
    `html[data-dsh-theme="${theme.id}"] body,`,
    `html[data-dsh-theme="${theme.id}"] body[data-ds-dark-theme] {`,
    `  background-color: ${tokens.bg};`,
    `  color: ${tokens.fg};`,
    `}`,
  ].join('\n')
}

/** Render all 10 built-in themes into a single compact CSS bundle. */
export function renderAllBuiltinThemesCss(): string {
  return BUILTIN_THEMES.map(renderBuiltinThemeCss).join('\n\n')
}

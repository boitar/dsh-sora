/**
 * 10 WCAG-verified pure CSS themes + minimalist full-shell CSS (`dsh-sora-minimal-shell.css`)
 * + legacy removed-skin fallback migration for `@dsh-sora/dsh-offline-skins`.
 *
 * CRITICAL INVARIANT:
 * The minimalist shell stylesheet MUST NEVER hide, clip, transform, or obstruct
 * native DSH Composer controls — specifically `[data-slot="conversation.input.model"]`
 * (model & reasoning_effort selector), `[data-slot="conversation.input.permission"]`,
 * and `[data-slot="conversation.input.plan"]`.
 *
 * @module @dsh-sora/dsh-offline-skins/themes
 */

import {
  derivePaletteTokens,
  mixOklab,
  type CorePalette,
  type DerivedPaletteTokens,
  type ThemeAppearance,
} from './color-engine.ts'

export interface BuiltinThemeDefinition extends CorePalette {
  readonly id: string
  readonly name: string
  readonly nameZh: string
  readonly description: string
  readonly descriptionZh: string
  readonly tokens: DerivedPaletteTokens
}

interface RawThemePreset extends CorePalette {
  readonly id: string
  readonly name: string
  readonly nameZh: string
  readonly description: string
  readonly descriptionZh: string
}

const RAW_BUILTIN_THEMES: readonly RawThemePreset[] = [
  // ── Light (4) ──────────────────────────────────────────────────────────────
  {
    id: 'light-default',
    name: 'Light Default',
    nameZh: '浅色默认',
    description: 'Crisp macOS neutral white canvas with cobalt accent.',
    descriptionZh: '清透中性灰白画布配克制钴蓝主色。',
    appearance: 'light',
    bg: '#ffffff',
    bgElevated: '#f6f6f8',
    fg: '#18181b',
    accent: '#2b5ce6',
  },
  {
    id: 'latte',
    name: 'Latte',
    nameZh: '拿铁浅灰',
    description: 'Soft Catppuccin Latte slate paper with crisp violet accent.',
    descriptionZh: '柔和拿铁灰纸质感配清雅紫罗兰强调色。',
    appearance: 'light',
    bg: '#eff1f5',
    bgElevated: '#e6e9ef',
    fg: '#4c4f69',
    accent: '#7235d9',
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light',
    nameZh: '暖阳浅米',
    description: 'Warm parchment low-glare daylight tone with ocean blue.',
    descriptionZh: '低眩光暖羊皮纸护眼底色配深海蓝主色。',
    appearance: 'light',
    bg: '#fdf6e3',
    bgElevated: '#f2ebd8',
    fg: '#465860',
    accent: '#1e78b8',
  },
  {
    id: 'gruvbox-light',
    name: 'Gruvbox Light',
    nameZh: '复古暖纸',
    description: 'Warm retro ivory with grounded rust-amber ink.',
    descriptionZh: '温暖复古象牙纸色配沉稳铁锈琥珀主色。',
    appearance: 'light',
    bg: '#fbf1c7',
    bgElevated: '#f2e5bc',
    fg: '#3c3836',
    accent: '#af3a03',
  },

  // ── Dark (6) ───────────────────────────────────────────────────────────────
  {
    id: 'dark-default',
    name: 'Dark Default',
    nameZh: '深色默认',
    description: 'Restrained macOS charcoal neutral dark with clear ice blue.',
    descriptionZh: '克制中性深炭灰界面配通透冰蓝主色。',
    appearance: 'dark',
    bg: '#121316',
    bgElevated: '#18191d',
    fg: '#ececef',
    accent: '#6b9bff',
  },
  {
    id: 'mocha',
    name: 'Mocha',
    nameZh: '摩卡夜幕',
    description: 'Velvet Catppuccin Mocha dark with soothing lavender.',
    descriptionZh: '丝绒摩卡深紫夜色配柔和薰衣草主色。',
    appearance: 'dark',
    bg: '#1e1e2e',
    bgElevated: '#181825',
    fg: '#cdd6f4',
    accent: '#cba6f7',
  },
  {
    id: 'nord',
    name: 'Nord',
    nameZh: '北欧冰蓝',
    description: 'Arctic slate blue-gray with frost cyan accent.',
    descriptionZh: '北极冰川灰蓝基调配霜青强调色。',
    appearance: 'dark',
    bg: '#262b36',
    bgElevated: '#2e3440',
    fg: '#eceff4',
    accent: '#88c0d0',
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    nameZh: '东京夜景',
    description: 'Deep twilight indigo with luminous sky blue.',
    descriptionZh: '深邃暮色靛青配澄澈晴空蓝。',
    appearance: 'dark',
    bg: '#1a1b26',
    bgElevated: '#16161e',
    fg: '#c0caf5',
    accent: '#7aa2f7',
  },
  {
    id: 'dracula',
    name: 'Dracula',
    nameZh: '德古拉暗紫',
    description: 'Balanced charcoal-plum canvas with crisp violet.',
    descriptionZh: '沉静暗紫炭灰底色配清亮紫韵主色。',
    appearance: 'dark',
    bg: '#242631',
    bgElevated: '#1e2029',
    fg: '#f4f4ee',
    accent: '#bd93f9',
  },
  {
    id: 'oled',
    name: 'OLED Black',
    nameZh: 'OLED 纯黑',
    description: 'True #000000 canvas with OLED-safe elevated borders and surfaces.',
    descriptionZh: '纯粹零背光纯黑画布，内置 OLED 暗界保护层级。',
    appearance: 'dark',
    bg: '#000000',
    bgElevated: '#0c0c0e',
    fg: '#ededed',
    accent: '#5e95ff',
  },
]

export const BUILTIN_THEMES: readonly BuiltinThemeDefinition[] = RAW_BUILTIN_THEMES.map((preset) => ({
  ...preset,
  tokens: derivePaletteTokens(preset),
}))

export const DEFAULT_LIGHT_THEME_ID = 'light-default'
export const DEFAULT_DARK_THEME_ID = 'dark-default'
export const CUSTOM_THEME_ID = 'custom'

/**
 * Removed image-heavy third-party skin IDs and their original appearance polarity
 * for seamless fallback migration (`light-default` / `dark-default`).
 */
export const REMOVED_LEGACY_IMAGE_SKINS: Readonly<Record<string, ThemeAppearance>> = {
  'blue-fantasy': 'light',
  'whale-song': 'dark',
  blueprint: 'dark',
  'crt-phosphor': 'dark',
  'maid-atelier': 'dark',
}

/** Previous builtin theme IDs renamed in v0.2. */
export const LEGACY_THEME_ALIASES: Readonly<Record<string, string>> = {
  'catppuccin-mocha': 'mocha',
  'catppuccin-latte': 'latte',
  'oled-black': 'oled',
  'gruvbox-dark': 'dark-default',
  'one-dark': 'dark-default',
  'rose-pine': 'dark-default',
}

export function getBuiltinThemeById(id: string): BuiltinThemeDefinition | undefined {
  return BUILTIN_THEMES.find((theme) => theme.id === id)
}

export interface LegacyMigrationResult {
  readonly themeId: string
  readonly migratedFromRemovedSkin: boolean
  readonly originalId?: string
  readonly appearance: ThemeAppearance
}

/**
 * Migrate any legacy persisted selection (old image skin or old v0.1 theme id)
 * to a valid v0.2 theme id while preserving its light/dark polarity.
 */
export function resolveMigratedThemeId(
  id: string | null | undefined,
  preferredAppearance?: ThemeAppearance,
): LegacyMigrationResult {
  if (!id) {
    return {
      themeId: preferredAppearance === 'light' ? DEFAULT_LIGHT_THEME_ID : DEFAULT_DARK_THEME_ID,
      migratedFromRemovedSkin: false,
      appearance: preferredAppearance === 'light' ? 'light' : 'dark',
    }
  }
  const direct = getBuiltinThemeById(id)
  if (direct) {
    return { themeId: direct.id, migratedFromRemovedSkin: false, appearance: direct.appearance }
  }
  const alias = LEGACY_THEME_ALIASES[id]
  if (alias) {
    const target = getBuiltinThemeById(alias)!
    return { themeId: target.id, migratedFromRemovedSkin: false, appearance: target.appearance }
  }
  if (id in REMOVED_LEGACY_IMAGE_SKINS) {
    const polarity = preferredAppearance ?? REMOVED_LEGACY_IMAGE_SKINS[id]
    const fallbackId = polarity === 'light' ? DEFAULT_LIGHT_THEME_ID : DEFAULT_DARK_THEME_ID
    return {
      themeId: fallbackId,
      migratedFromRemovedSkin: true,
      originalId: id,
      appearance: polarity,
    }
  }
  const polarity: ThemeAppearance = preferredAppearance === 'light' ? 'light' : 'dark'
  return {
    themeId: polarity === 'light' ? DEFAULT_LIGHT_THEME_ID : DEFAULT_DARK_THEME_ID,
    migratedFromRemovedSkin: true,
    originalId: id,
    appearance: polarity,
  }
}

/**
 * Render scoped CSS variable overrides for a derived 9-token palette targeting
 * DSH v0.2.2-rc.5's real `--dsw-alias-*`, `--dsw-specific-*`, and `--dsh-*` tokens.
 */
export function renderPaletteVariablesCss(
  themeAttrValue: string,
  tokens: DerivedPaletteTokens,
): string {
  const isLight = tokens.appearance === 'light'
  const hoverBg = mixOklab(tokens.bgElevated, tokens.fg, isLight ? 0.055 : 0.085)
  const activeBg = mixOklab(tokens.bgElevated, tokens.fg, isLight ? 0.095 : 0.13)
  const accentHover = mixOklab(tokens.accent, isLight ? '#000000' : '#ffffff', 0.12)
  const accentTint = mixOklab(tokens.bg, tokens.accent, isLight ? 0.1 : 0.18)
  const userBubble = mixOklab(tokens.bg, tokens.fg, isLight ? 0.045 : 0.075)
  const codeBanner = mixOklab(tokens.codeBg, tokens.fg, isLight ? 0.035 : 0.05)
  const borderStrong = mixOklab(tokens.border, tokens.fg, isLight ? 0.14 : 0.18)
  const dimmedFg = mixOklab(tokens.fgMuted, tokens.bg, 0.25)

  const sel = [
    `:root[data-dsh-theme="${themeAttrValue}"]`,
    `html[data-dsh-theme="${themeAttrValue}"] body`,
    `html[data-dsh-theme="${themeAttrValue}"] body[data-ds-dark-theme]`,
    `html[data-platform="darwin"][data-dsh-theme="${themeAttrValue}"] body`,
    `html[data-platform="darwin"][data-dsh-theme="${themeAttrValue}"] body[data-ds-dark-theme]`,
  ].join(',\n')

  return `${sel} {
  color-scheme: ${tokens.appearance};
  --dsh-bg: ${tokens.bg};
  --dsh-bg-elevated: ${tokens.bgElevated};
  --dsh-surface: ${tokens.surface};
  --dsh-fg: ${tokens.fg};
  --dsh-fg-muted: ${tokens.fgMuted};
  --dsh-border: ${tokens.border};
  --dsh-code-bg: ${tokens.codeBg};
  --dsh-accent: ${tokens.accent};
  --dsh-accent-fg: ${tokens.accentFg};

  /* DSH v0.2.2-rc.5 backgrounds & surfaces */
  --dsw-alias-bg-base: ${tokens.bg};
  --dsw-alias-bg-layer-1: ${tokens.bgElevated};
  --dsw-alias-bg-layer-2: ${tokens.surface};
  --dsw-alias-bg-layer-3: ${hoverBg};
  --dsw-alias-bg-overlay: ${tokens.surface};
  --dsw-alias-bg-module-platform: ${tokens.bgElevated};
  --dsw-alias-bg-skeleton: ${tokens.surface};
  --dsw-alias-card-fill: ${tokens.bgElevated};
  --dsw-alias-card-fill-hover: ${hoverBg};
  --dsw-alias-card-tile-fill: ${tokens.surface};
  --dsw-alias-settings-card-fill: ${tokens.bgElevated};
  --dsw-alias-settings-card-stroke: ${tokens.border};

  /* Sidebar */
  --dsw-specific-sidebar-fill: ${tokens.bgElevated};
  --dsw-specific-sidebar-tint: ${tokens.bgElevated};
  --dsw-specific-sidebar-wash-top: ${tokens.bgElevated};
  --dsw-specific-sidebar-wash-bottom: ${tokens.bgElevated};
  --dsw-specific-sidebar-nav-item-active: ${activeBg};
  --dsw-specific-sidebar-nav-item-active-accent: ${accentTint};

  /* Labels / typography */
  --dsw-alias-label-primary: ${tokens.fg};
  --dsw-alias-label-secondary: ${tokens.fgMuted};
  --dsw-alias-label-tertiary: ${tokens.fgMuted};
  --dsw-alias-label-caption: ${tokens.fgMuted};
  --dsw-alias-label-dimmed: ${dimmedFg};
  --dsw-alias-label-on-color: ${tokens.accentFg};
  --dsw-alias-link: ${tokens.accent};
  --dsw-alias-menu-icon: ${tokens.fgMuted};

  /* Borders */
  --dsw-alias-border-l1: ${tokens.border};
  --dsw-alias-border-l2: ${tokens.border};
  --dsw-alias-border-l3: ${borderStrong};
  --dsw-alias-border-l4: ${borderStrong};
  --dsw-alias-border-selected: ${tokens.accent};
  --dsw-elevation-stroke-color: ${tokens.border};
  --dsw-focus-ring-color: ${tokens.accent};

  /* Interactive & business accent */
  --dsw-alias-state-business-primary: ${tokens.accent};
  --dsw-alias-state-business-tertiary: ${accentTint};
  --dsw-alias-interactive-bg-hover: ${hoverBg};
  --dsw-alias-interactive-bg-active: ${activeBg};
  --dsw-alias-interactive-bg-hover-solid: ${hoverBg};
  --dsw-alias-interactive-bg-hover-accent: ${accentTint};
  --dsw-alias-button-info-fill: ${tokens.accent};
  --dsw-alias-button-info-hover: ${accentHover};
  --dsw-alias-button-elevated-fill: ${tokens.surface};
  --dsw-alias-button-floating-fill: ${tokens.surface};
  --dsw-alias-button-floating-hover: ${hoverBg};

  /* Inputs, bubbles, menus, markdown code */
  --dsw-specific-input-major: ${tokens.bgElevated};
  --dsw-specific-selector: ${tokens.surface};
  --dsw-specific-bubble: ${userBubble};
  --dsw-specific-bubble-highlight: ${accentTint};
  --dsw-specific-menu: ${tokens.surface};
  --dsw-menu-surface-fill: ${tokens.surface};
  --dsw-alias-menu-group-header-fill: ${tokens.bgElevated};
  --dsw-alias-tooltip-bg: ${isLight ? '#18181b' : tokens.surface};
  --dsw-alias-hovercard-bg: ${tokens.surface};
  --dsw-alias-toast-bg: ${isLight ? '#18181b' : tokens.surface};
  --dsw-alias-markdown-code-block: ${tokens.codeBg};
  --dsw-alias-markdown-code-block-banner: ${codeBanner};
  --dsw-alias-markdown-inline-code: ${tokens.codeBg};
  --dsw-alias-markdown-tag: ${tokens.surface};
  --shiki-background: ${tokens.codeBg};
  --shiki-foreground: ${tokens.fg};

  /* Scrollbars */
  --dsw-alias-scrollbar-bg-l1: ${tokens.border};
  --dsw-alias-scrollbar-bg-l2: ${tokens.border};
  --dsw-alias-scrollbar-hover-l1: ${borderStrong};
  --dsw-alias-scrollbar-hover-l2: ${borderStrong};
  --dsh-scrollbar-thumb: ${tokens.border};
  --dsh-scrollbar-thumb-hover: ${borderStrong};
  --dsh-scrollbar-width: 6px;
}
`
}

/**
 * Minimalist full-application shell stylesheet (`dsh-sora-minimal-shell.css`).
 *
 * Strictly preserves all native Composer controls (`conversation.input.model`,
 * `conversation.input.permission`, `conversation.input.plan`) without applying
 * `transform`, `contain: paint`, or `overflow: hidden` on `[data-composer-card]`.
 */
export const MINIMAL_SHELL_CSS = `
/* dsh-sora-minimal-shell.css — Restrained macOS minimalist shell for DSH v0.2.2-rc.5 */
html[data-dsh-theme] {
  --dsh-chat-content-width: min(740px, 68ch, calc(100% - 48px));
  --dsh-composer-card-max-width: calc(var(--dsh-chat-content-width) + 28px);
}

html[data-dsh-theme] body {
  background-color: var(--dsh-bg, var(--dsw-alias-bg-base));
  color: var(--dsh-fg, var(--dsw-alias-label-primary));
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

/* Header bar */
html[data-dsh-theme] header[data-window-drag] {
  border-bottom: 1px solid var(--dsh-border, var(--dsw-alias-border-l1));
  background: var(--dsh-bg, var(--dsw-alias-bg-base));
}

/* Conversation readability & user message surface */
html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"] {
  --dsh-chat-content-width: min(740px, 68ch, calc(100% - 48px));
}

html[data-dsh-theme] [data-chat-flow-kind="user"] > div {
  border-radius: 14px;
}

/* Code blocks */
html[data-dsh-theme] .md-code-block {
  border-radius: 10px;
  border: 1px solid var(--dsh-border, var(--dsw-alias-border-l1));
  background: var(--dsh-code-bg, var(--dsw-alias-markdown-code-block));
}

html[data-dsh-theme] .md-code-block [data-code-block-banner] {
  border-bottom: 1px solid var(--dsh-border, var(--dsw-alias-border-l1));
  border-top-left-radius: 9px;
  border-top-right-radius: 9px;
  font-variant-numeric: tabular-nums;
}

html[data-dsh-theme] .md-code-block pre.shiki.css-variables {
  background: transparent !important;
}

/* Floating 14px minimalist Composer — NEVER clips/transforms/hides native model, reasoning_effort, or permission selectors */
html[data-dsh-theme] [data-composer-seat][data-conversation-region="composer"] {
  z-index: 9;
}

html[data-dsh-theme] [data-composer-card] {
  border-radius: 14px;
  border: 1px solid var(--dsh-border, var(--dsw-alias-border-l2));
  background: var(--dsw-specific-input-major, var(--dsh-bg-elevated));
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.06);
  overflow: visible;
}

html[data-dsh-theme] [data-composer-card]:focus-within {
  border-color: color-mix(in srgb, var(--dsh-accent, var(--dsw-alias-state-business-primary)) 55%, var(--dsh-border, transparent));
}

/* Explicit legibility & alignment guarantee for native model/reasoning/permission/plan selectors */
html[data-dsh-theme] [data-slot="conversation.input.model"] button,
html[data-dsh-theme] [data-slot="conversation.input.permission"] button,
html[data-dsh-theme] [data-slot="conversation.input.plan"] button {
  color: var(--dsh-fg, var(--dsw-alias-label-primary));
  opacity: 1;
  visibility: visible;
}

html[data-dsh-theme] [data-slot="conversation.input.model"] button:hover,
html[data-dsh-theme] [data-slot="conversation.input.permission"] button:hover,
html[data-dsh-theme] [data-slot="conversation.input.plan"] button:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}

/* Desktop shell default: disable accidental drag-selection on fixed UI chrome,
   while precisely whitelisting copyable content, editors, terminals, and alerts. */
html[data-dsh-theme],
html[data-dsh-theme] body,
html[data-dsh-theme] button,
html[data-dsh-theme] [role="button"],
html[data-dsh-theme] [role="tab"],
html[data-dsh-theme] [role="menuitem"],
html[data-dsh-theme] [role="menuitemradio"],
html[data-dsh-theme] header[data-window-drag],
html[data-dsh-theme] [data-composer-dock],
html[data-dsh-theme] [data-slot="sidebar.brand"],
html[data-dsh-theme] [data-slot^="sidebar.brand."],
html[data-dsh-theme] [data-slot="sidebar.brand.mark"],
html[data-dsh-theme] [data-slot="sidebar.brand.name"],
html[data-dsh-theme] [data-slot="conversation.hero.brand.mark"],
html[data-dsh-theme] [data-slot^="conversation.input."],
html[data-dsh-theme] [data-slot="conversation.input.model"],
html[data-dsh-theme] [data-slot="conversation.input.permission"],
html[data-dsh-theme] [data-slot="conversation.input.plan"] {
  -webkit-user-select: none;
  user-select: none;
}

html[data-dsh-theme] input,
html[data-dsh-theme] textarea,
html[data-dsh-theme] [contenteditable="true"],
html[data-dsh-theme] [contenteditable=""],
html[data-dsh-theme] [role="textbox"],
html[data-dsh-theme] [data-chat-flow],
html[data-dsh-theme] [data-chat-flow-kind],
html[data-dsh-theme] [data-text-interaction-surface],
html[data-dsh-theme] pre,
html[data-dsh-theme] code,
html[data-dsh-theme] .md-code-block,
html[data-dsh-theme] .md-code-block pre.shiki,
html[data-dsh-theme] .dsh-artifact__source,
html[data-dsh-theme] .dsh-artifact__stage,
html[data-dsh-theme] .dsh-artifact__emptyexample,
html[data-dsh-theme] .dsh-artifact__emptyroot,
html[data-dsh-theme] .xterm,
html[data-dsh-theme] .xterm-screen,
html[data-dsh-theme] .xterm-rows,
html[data-dsh-theme] .cm-content,
html[data-dsh-theme] .cm-line,
html[data-dsh-theme] [data-shortcut-modal="settings"] [role="alert"],
html[data-dsh-theme] [data-shortcut-modal="settings"] code,
html[data-dsh-theme] [data-shortcut-modal="settings"] pre,
html[data-dsh-theme] .dsh-sora-about__meta-val,
html[data-dsh-theme] [data-copy-version],
html[data-dsh-theme] [data-selectable="true"] {
  -webkit-user-select: text;
  user-select: text;
}

html[data-dsh-theme] [data-chat-flow] button,
html[data-dsh-theme] [data-chat-flow] [role="button"],
html[data-dsh-theme] [data-chat-flow-kind] button,
html[data-dsh-theme] [data-chat-flow-kind] [role="button"],
html[data-dsh-theme] [data-text-interaction-surface] button,
html[data-dsh-theme] [data-text-interaction-surface] [role="button"],
html[data-dsh-theme] .md-code-block button,
html[data-dsh-theme] .md-code-block [role="button"],
html[data-dsh-theme] [data-code-block-banner] button {
  -webkit-user-select: none;
  user-select: none;
}

/* Selection & tabular numerals */
/* Global desktop-shell non-selectable chrome */
html[data-dsh-theme],
html[data-dsh-theme] body,
html[data-dsh-theme] button,
html[data-dsh-theme] [role="button"],
html[data-dsh-theme] [role="tab"],
html[data-dsh-theme] [role="menuitem"],
html[data-dsh-theme] [role="menuitemradio"],
html[data-dsh-theme] header[data-window-drag],
html[data-dsh-theme] [data-composer-dock],
html[data-dsh-theme] [data-slot="sidebar.brand"],
html[data-dsh-theme] [data-slot^="sidebar.brand."],
html[data-dsh-theme] [data-slot="conversation.hero.brand.mark"],
html[data-dsh-theme] [data-slot^="conversation.input."] {
  user-select: none;
  -webkit-user-select: none;
}

/* Explicit content selection whitelist */
html[data-dsh-theme] input,
html[data-dsh-theme] textarea,
html[data-dsh-theme] [contenteditable="true"],
html[data-dsh-theme] [contenteditable=""],
html[data-dsh-theme] [role="textbox"],
html[data-dsh-theme] [data-chat-flow],
html[data-dsh-theme] [data-chat-flow-kind],
html[data-dsh-theme] [data-text-interaction-surface],
html[data-dsh-theme] pre,
html[data-dsh-theme] code,
html[data-dsh-theme] .md-code-block,
html[data-dsh-theme] .md-code-block pre.shiki,
html[data-dsh-theme] .dsh-artifact__source,
html[data-dsh-theme] .dsh-artifact__stage,
html[data-dsh-theme] .dsh-artifact__emptyexample,
html[data-dsh-theme] .dsh-artifact__emptyroot,
html[data-dsh-theme] .xterm,
html[data-dsh-theme] .xterm-screen,
html[data-dsh-theme] .xterm-rows,
html[data-dsh-theme] .cm-content,
html[data-dsh-theme] .cm-line,
html[data-dsh-theme] [data-shortcut-modal="settings"] [role="alert"],
html[data-dsh-theme] [data-shortcut-modal="settings"] code,
html[data-dsh-theme] [data-shortcut-modal="settings"] pre,
html[data-dsh-theme] .dsh-sora-about__meta-val,
html[data-dsh-theme] [data-copy-version],
html[data-dsh-theme] [data-selectable="true"] {
  user-select: text;
  -webkit-user-select: text;
}

/* Keep buttons inside selectable chat & code surfaces non-selectable */
html[data-dsh-theme] [data-chat-flow] button,
html[data-dsh-theme] [data-chat-flow] [role="button"],
html[data-dsh-theme] [data-chat-flow-kind] button,
html[data-dsh-theme] [data-chat-flow-kind] [role="button"],
html[data-dsh-theme] [data-text-interaction-surface] button,
html[data-dsh-theme] [data-text-interaction-surface] [role="button"],
html[data-dsh-theme] .md-code-block button,
html[data-dsh-theme] .md-code-block [role="button"] {
  user-select: none;
  -webkit-user-select: none;
}

html[data-dsh-theme] ::selection {
  background: color-mix(in srgb, var(--dsh-accent, #2b5ce6) 24%, transparent);
  color: var(--dsh-fg, inherit);
}

html[data-dsh-theme] [data-composer-dock],
html[data-dsh-theme] time {
  font-variant-numeric: tabular-nums;
}

/* 6px ultra-fine scrollbars */
html[data-dsh-theme] ::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

html[data-dsh-theme] ::-webkit-scrollbar-track {
  background: transparent;
}

html[data-dsh-theme] ::-webkit-scrollbar-thumb {
  background: var(--dsh-border, rgba(128, 128, 128, 0.25));
  border-radius: 999px;
}

html[data-dsh-theme] ::-webkit-scrollbar-thumb:hover {
  background: var(--dsw-alias-scrollbar-hover-l1, rgba(128, 128, 128, 0.45));
}

/* "Hold to peek entire UI" — strictly scoped to Settings modal & its backdrop only */
html[data-dsh-peek-shell="true"] body > div[role="presentation"]:has(> [data-shortcut-modal="settings"]) > div[aria-hidden="true"],
html[data-dsh-peek-shell="true"] [data-shortcut-modal="settings"] {
  opacity: 0.06 !important;
  backdrop-filter: none !important;
  transition: opacity 90ms ease !important;
}

@media (prefers-reduced-motion: reduce) {
  html[data-dsh-theme] *,
  html[data-dsh-theme] *::before,
  html[data-dsh-theme] *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }
}

/* Custom offline background image layer & dual-mode readability guardrails.
   Never sets z-index on #root and never touches [data-composer-card] transform/contain/overflow. */
html[data-dsh-bg="custom"] {
  background: var(--dsh-bg, var(--dsw-alias-bg-base));
}

html[data-dsh-bg="custom"] body {
  background: transparent !important;
  isolation: isolate;
}

html[data-dsh-bg="custom"] body::before {
  content: "";
  position: fixed;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  background-image: var(--dsh-custom-bg-image, none);
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
  opacity: var(--dsh-custom-bg-opacity, 0.18);
  filter: none;
}

/* Activate blur filter compositing layer ONLY when blurPx > 0 (VDI zero-filter default) */
html[data-dsh-bg="custom"][data-dsh-bg-blur="on"] body::before {
  inset: -24px;
  filter: blur(var(--dsh-custom-bg-blur, 0px));
}

html[data-dsh-bg="custom"] body,
html[data-dsh-bg="custom"] body[data-ds-dark-theme] {
  --dsw-alias-bg-base: color-mix(in srgb, var(--dsh-bg) calc(var(--dsh-bg-surface-alpha, 0.88) * 100%), transparent);
  --dsw-specific-sidebar-fill: color-mix(in srgb, var(--dsh-bg-elevated) calc(min(0.96, var(--dsh-bg-surface-alpha, 0.88) + 0.04) * 100%), transparent);
  --dsw-specific-sidebar-tint: color-mix(in srgb, var(--dsh-bg-elevated) calc(min(0.96, var(--dsh-bg-surface-alpha, 0.88) + 0.04) * 100%), transparent);
  --dsw-specific-sidebar-wash-top: color-mix(in srgb, var(--dsh-bg-elevated) calc(min(0.96, var(--dsh-bg-surface-alpha, 0.88) + 0.04) * 100%), transparent);
  --dsw-specific-sidebar-wash-bottom: color-mix(in srgb, var(--dsh-bg-elevated) calc(min(0.96, var(--dsh-bg-surface-alpha, 0.88) + 0.04) * 100%), transparent);
  --dsw-specific-input-major: color-mix(in srgb, var(--dsh-bg-elevated) calc(max(0.92, var(--dsh-bg-surface-alpha, 0.88)) * 100%), transparent);
  --dsw-alias-markdown-code-block: color-mix(in srgb, var(--dsh-code-bg) calc(max(0.92, var(--dsh-bg-surface-alpha, 0.88)) * 100%), transparent);
  /* Modals, settings, dropdown menus, hovercards, and tooltips remain 100% solid */
  --dsw-alias-bg-overlay: var(--dsh-surface);
  --dsw-specific-menu: var(--dsh-surface);
  --dsw-menu-surface-fill: var(--dsh-surface);
  --dsw-alias-hovercard-bg: var(--dsh-surface);
  --dsw-alias-settings-card-fill: var(--dsh-bg-elevated);
}

html[data-dsh-bg="custom"] header[data-window-drag] {
  background: color-mix(in srgb, var(--dsh-bg) calc(var(--dsh-bg-surface-alpha, 0.88) * 100%), transparent);
}

html[data-dsh-bg="custom"] .md-code-block {
  background: color-mix(in srgb, var(--dsh-code-bg) calc(max(0.92, var(--dsh-bg-surface-alpha, 0.88)) * 100%), transparent);
}

html[data-dsh-bg="custom"] [data-chat-flow-kind="user"] > div {
  background: color-mix(in srgb, var(--dsh-surface) calc(max(0.92, var(--dsh-bg-surface-alpha, 0.88)) * 100%), transparent);
}

html[data-dsh-bg="custom"] [data-shortcut-modal="settings"],
html[data-dsh-bg="custom"] [role="dialog"],
html[data-dsh-bg="custom"] [role="menu"],
html[data-dsh-bg="custom"] [role="listbox"],
html[data-dsh-bg="custom"] [role="tooltip"] {
  --dsw-alias-bg-base: var(--dsh-bg);
  --dsw-alias-bg-layer-1: var(--dsh-bg-elevated);
  --dsw-alias-bg-layer-2: var(--dsh-surface);
}

@media (prefers-reduced-transparency: reduce) {
  html[data-dsh-bg="custom"] body::before {
    opacity: 0 !important;
    filter: none !important;
  }
  html[data-dsh-bg="custom"] body,
  html[data-dsh-bg="custom"] body[data-ds-dark-theme] {
    --dsw-alias-bg-base: var(--dsh-bg);
    --dsw-specific-sidebar-fill: var(--dsh-bg-elevated);
    --dsw-specific-sidebar-tint: var(--dsh-bg-elevated);
    --dsw-specific-sidebar-wash-top: var(--dsh-bg-elevated);
    --dsw-specific-sidebar-wash-bottom: var(--dsh-bg-elevated);
    --dsw-specific-input-major: var(--dsh-bg-elevated);
    --dsw-alias-markdown-code-block: var(--dsh-code-bg);
  }
}
`

export function renderBuiltinThemeCss(theme: BuiltinThemeDefinition): string {
  return renderPaletteVariablesCss(theme.id, theme.tokens)
}

export function renderAllBuiltinThemesCss(): string {
  return `${MINIMAL_SHELL_CSS}\n${BUILTIN_THEMES.map(renderBuiltinThemeCss).join('\n')}`
}

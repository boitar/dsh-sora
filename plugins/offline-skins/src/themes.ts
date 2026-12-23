/**
 * 10 WCAG-verified pure CSS themes (2 flagship hand-tuned + 8 classic OKLab-derived)
 * + VDI-safe 760px minimalist full-shell CSS (`dsh-sora-minimal-shell.css`)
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
  type HandTunedPaletteOverrides,
  type ReadingWidthPreference,
  type ThemeAppearance,
} from './color-engine.ts'

export const READING_WIDTH_OPTIONS: readonly ReadingWidthPreference[] = ['standard', 'wide', 'full'] as const

export interface BuiltinThemeDefinition extends CorePalette {
  readonly id: string
  readonly name: string
  readonly nameZh: string
  readonly description: string
  readonly descriptionZh: string
  readonly flagship?: boolean
  readonly tokens: DerivedPaletteTokens
}

interface RawThemePreset extends CorePalette {
  readonly id: string
  readonly name: string
  readonly nameZh: string
  readonly description: string
  readonly descriptionZh: string
  readonly flagship?: boolean
  readonly handTuned?: HandTunedPaletteOverrides
}

const RAW_BUILTIN_THEMES: readonly RawThemePreset[] = [
  // ── Light (4) ──────────────────────────────────────────────────────────────
  {
    id: 'light-default',
    name: 'Paper White',
    nameZh: '纸墨白',
    description: 'Hand-tuned warm paper canvas with ink typography and restrained cobalt accent.',
    descriptionZh: '手调温润纸白画布配深墨正文与克制墨蓝主色。',
    flagship: true,
    appearance: 'light',
    bg: '#fbfbf9',
    bgElevated: '#f3f2ef',
    fg: '#1c1b19',
    accent: '#2f5bd8',
    handTuned: {
      raised: '#ffffff',
      sunken: '#f5f4f1',
      hover: '#eae9e5',
      active: '#e2e1dc',
      line: '#e6e4df',
      line2: '#d4d2cc',
      fg2: '#5c5a54',
      fg3: '#8c8a83',
      accentFg: '#ffffff',
      accentSoft: '#e9eefb',
      accentText: '#2f5bd8',
      ok: '#2f7d4f',
      warn: '#9a5b07',
      danger: '#c0392f',
    },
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
    name: 'Graphite Dark',
    nameZh: '石墨黑',
    description: 'Hand-tuned neutral graphite dark canvas with luminous ice-cobalt accent.',
    descriptionZh: '手调纯中性石墨暗底（不偏蓝）配清透浅蓝主色。',
    flagship: true,
    appearance: 'dark',
    bg: '#161618',
    bgElevated: '#111113',
    fg: '#ececee',
    accent: '#8aa6ff',
    handTuned: {
      raised: '#1d1d20',
      sunken: '#0e0e10',
      hover: '#1e1e22',
      active: '#28282d',
      line: '#29292e',
      line2: '#38383e',
      fg2: '#a5a5ad',
      fg3: '#71717a',
      accentFg: '#0c1022',
      accentSoft: '#1d2440',
      accentText: '#8aa6ff',
      ok: '#6fca93',
      warn: '#e6b05a',
      danger: '#f07a72',
    },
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

export const BUILTIN_THEMES: readonly BuiltinThemeDefinition[] = RAW_BUILTIN_THEMES.map((preset) => {
  const { handTuned, ...meta } = preset
  return {
    ...meta,
    tokens: derivePaletteTokens(preset, handTuned),
  }
})

export const DEFAULT_LIGHT_THEME_ID = 'light-default'
export const DEFAULT_DARK_THEME_ID = 'dark-default'
export const CUSTOM_THEME_ID = 'custom'

export const FLAGSHIP_THEME_IDS = [DEFAULT_LIGHT_THEME_ID, DEFAULT_DARK_THEME_ID] as const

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
 * Render scoped CSS variable overrides for a derived/hand-tuned semantic palette
 * targeting DSH v0.2.2-rc.5's real `--dsw-alias-*`, `--dsw-specific-*`,
 * `--dsw-elevation-*`, and `--dsh-*` tokens with VDI-safe solid surfaces.
 */
export function renderPaletteVariablesCss(
  themeAttrValue: string,
  tokens: DerivedPaletteTokens,
): string {
  const isLight = tokens.appearance === 'light'
  const accentHover = mixOklab(tokens.accent, isLight ? '#000000' : '#ffffff', 0.1)
  const userBubble = isLight ? tokens.sunken : tokens.raised
  const codeBanner = tokens.side
  const mask1 = isLight ? 'rgba(24, 24, 20, 0.28)' : 'rgba(0, 0, 0, 0.55)'
  const mask2 = isLight ? 'rgba(24, 24, 20, 0.16)' : 'rgba(0, 0, 0, 0.32)'
  const panelShadow = isLight
    ? `0 0 0 1px ${tokens.line}, 0 6px 16px rgba(24, 24, 20, 0.08)`
    : `0 0 0 1px ${tokens.line2}, 0 6px 16px rgba(0, 0, 0, 0.36)`
  const modalShadow = isLight
    ? `0 0 0 1px ${tokens.line2}, 0 10px 20px rgba(24, 24, 20, 0.12)`
    : `0 0 0 1px ${tokens.line2}, 0 10px 20px rgba(0, 0, 0, 0.45)`

  const sel = [
    `:root[data-dsh-theme="${themeAttrValue}"]`,
    `html[data-dsh-theme="${themeAttrValue}"] body`,
    `html[data-dsh-theme="${themeAttrValue}"] body[data-ds-dark-theme]`,
    `html[data-platform="darwin"][data-dsh-theme="${themeAttrValue}"] body`,
    `html[data-platform="darwin"][data-dsh-theme="${themeAttrValue}"] body[data-ds-dark-theme]`,
  ].join(',\n')

  return `${sel} {
  color-scheme: ${tokens.appearance};

  /* Core semantic palette tokens */
  --bg: ${tokens.bg};
  --side: ${tokens.side};
  --raised: ${tokens.raised};
  --sunken: ${tokens.sunken};
  --hover: ${tokens.hover};
  --active: ${tokens.active};
  --line: ${tokens.line};
  --line-2: ${tokens.line2};
  --fg: ${tokens.fg};
  --fg-2: ${tokens.fg2};
  --fg-3: ${tokens.fg3};
  --accent: ${tokens.accent};
  --accent-fg: ${tokens.accentFg};
  --accent-soft: ${tokens.accentSoft};
  --accent-text: ${tokens.accentText};
  --ok: ${tokens.ok};
  --ok-soft: ${tokens.okSoft};
  --warn: ${tokens.warn};
  --warn-soft: ${tokens.warnSoft};
  --danger: ${tokens.danger};
  --danger-soft: ${tokens.dangerSoft};
  --diff-add: ${tokens.diffAdd};
  --diff-del: ${tokens.diffDel};

  /* Scoped --dsh-* aliases (including legacy v0.2 aliases) */
  --dsh-bg: ${tokens.bg};
  --dsh-side: ${tokens.side};
  --dsh-bg-elevated: ${tokens.bgElevated};
  --dsh-raised: ${tokens.raised};
  --dsh-sunken: ${tokens.sunken};
  --dsh-surface: ${tokens.surface};
  --dsh-hover: ${tokens.hover};
  --dsh-active: ${tokens.active};
  --dsh-line: ${tokens.line};
  --dsh-line-2: ${tokens.line2};
  --dsh-border: ${tokens.border};
  --dsh-fg: ${tokens.fg};
  --dsh-fg-2: ${tokens.fg2};
  --dsh-fg-3: ${tokens.fg3};
  --dsh-fg-muted: ${tokens.fgMuted};
  --dsh-code-bg: ${tokens.codeBg};
  --dsh-accent: ${tokens.accent};
  --dsh-accent-fg: ${tokens.accentFg};
  --dsh-accent-soft: ${tokens.accentSoft};
  --dsh-accent-text: ${tokens.accentText};
  --dsh-ok: ${tokens.ok};
  --dsh-ok-soft: ${tokens.okSoft};
  --dsh-warn: ${tokens.warn};
  --dsh-warn-soft: ${tokens.warnSoft};
  --dsh-danger: ${tokens.danger};
  --dsh-danger-soft: ${tokens.dangerSoft};
  --dsh-diff-add: ${tokens.diffAdd};
  --dsh-diff-del: ${tokens.diffDel};

  /* VDI-safe zero-blur masks & constrained overlay elevations (blur <= 20px) */
  --dsw-mask-blur: none;
  --dsw-menu-backdrop-filter: none;
  --dsw-alias-bg-mask-1: ${mask1};
  --dsw-alias-bg-mask-2: ${mask2};
  --dsw-elevation-stroke-color: ${tokens.line};
  --dsw-elevation-stroke: 0 0 0 1px var(--dsw-elevation-stroke-color);
  --dsw-elevation-soft: 0 0 0 1px ${tokens.line};
  --dsw-elevation-panel: ${panelShadow};
  --dsw-elevation-prominent: ${modalShadow};

  /* DSH v0.2.2-rc.5 backgrounds & surfaces */
  --dsw-alias-bg-base: ${tokens.bg};
  --dsw-alias-bg-layer-1: ${tokens.side};
  --dsw-alias-bg-layer-2: ${tokens.raised};
  --dsw-alias-bg-layer-3: ${tokens.hover};
  --dsw-alias-bg-overlay: ${tokens.raised};
  --dsw-alias-bg-module-platform: ${tokens.side};
  --dsw-alias-bg-skeleton: ${tokens.sunken};
  --dsw-alias-card-fill: ${tokens.raised};
  --dsw-alias-card-fill-hover: ${tokens.hover};
  --dsw-alias-card-tile-fill: ${tokens.sunken};
  --dsw-alias-settings-card-fill: ${tokens.raised};
  --dsw-alias-settings-card-stroke: ${tokens.line};

  /* Sidebar */
  --dsw-specific-sidebar-fill: ${tokens.side};
  --dsw-specific-sidebar-tint: ${tokens.side};
  --dsw-specific-sidebar-wash-top: ${tokens.side};
  --dsw-specific-sidebar-wash-bottom: ${tokens.side};
  --dsw-specific-sidebar-nav-item-active: ${tokens.active};
  --dsw-specific-sidebar-nav-item-active-accent: ${tokens.accentSoft};

  /* Labels / typography */
  --dsw-alias-label-primary: ${tokens.fg};
  --dsw-alias-label-secondary: ${tokens.fg2};
  --dsw-alias-label-tertiary: ${tokens.fg3};
  --dsw-alias-label-caption: ${tokens.fg3};
  --dsw-alias-label-dimmed: ${tokens.fg3};
  --dsw-alias-label-on-color: ${tokens.accentFg};
  --dsw-alias-link: ${tokens.accentText};
  --dsw-alias-menu-icon: ${tokens.fg2};

  /* Borders */
  --dsw-alias-border-l1: ${tokens.line};
  --dsw-alias-border-l2: ${tokens.line};
  --dsw-alias-border-l3: ${tokens.line2};
  --dsw-alias-border-l4: ${tokens.line2};
  --dsw-alias-border-selected: ${tokens.accent};
  --dsw-focus-ring-color: ${tokens.accent};

  /* Interactive & business accent */
  --dsw-alias-state-business-primary: ${tokens.accent};
  --dsw-alias-state-business-tertiary: ${tokens.accentSoft};
  --dsw-alias-state-success-primary: ${tokens.ok};
  --dsw-alias-state-success-secondary: ${tokens.ok};
  --dsw-alias-state-success-tertiary: ${tokens.okSoft};
  --dsw-alias-state-warn-primary: ${tokens.warn};
  --dsw-alias-state-warn-label: ${tokens.warn};
  --dsw-alias-state-warn-secondary: ${tokens.warn};
  --dsw-alias-state-warn-tertiary: ${tokens.warnSoft};
  --dsw-alias-state-error-primary: ${tokens.danger};
  --dsw-alias-state-error-secondary: ${tokens.danger};
  --dsw-alias-interactive-bg-hover: ${tokens.hover};
  --dsw-alias-interactive-bg-active: ${tokens.active};
  --dsw-alias-interactive-bg-hover-solid: ${tokens.hover};
  --dsw-alias-interactive-bg-hover-accent: ${tokens.accentSoft};
  --dsw-alias-button-info-fill: ${tokens.accent};
  --dsw-alias-button-info-hover: ${accentHover};
  --dsw-alias-button-elevated-fill: ${tokens.raised};
  --dsw-alias-button-floating-fill: ${tokens.raised};
  --dsw-alias-button-floating-hover: ${tokens.hover};

  /* Inputs, bubbles, menus, markdown code & diff */
  --dsw-specific-input-major: ${tokens.raised};
  --dsw-specific-selector: ${tokens.sunken};
  --dsw-specific-bubble: ${userBubble};
  --dsw-specific-bubble-highlight: ${tokens.accentSoft};
  --dsw-specific-menu: ${tokens.raised};
  --dsw-menu-surface-fill: ${tokens.raised};
  --dsw-alias-menu-group-header-fill: ${tokens.side};
  --dsw-alias-tooltip-bg: ${isLight ? '#1c1b19' : tokens.raised};
  --dsw-alias-hovercard-bg: ${tokens.raised};
  --dsw-alias-toast-bg: ${isLight ? '#1c1b19' : tokens.raised};
  --dsw-alias-markdown-code-block: ${tokens.sunken};
  --dsw-alias-markdown-code-block-banner: ${codeBanner};
  --dsw-alias-markdown-inline-code: ${tokens.sunken};
  --dsw-alias-markdown-tag: ${tokens.sunken};
  --dsw-alias-code-diff-added: ${tokens.diffAdd};
  --dsw-alias-code-diff-deleted: ${tokens.diffDel};
  --dsw-alias-file-diff-added-bg: ${tokens.diffAdd};
  --dsw-alias-file-diff-added-gutter: ${tokens.diffAdd};
  --dsw-alias-file-diff-added-marker: ${tokens.ok};
  --dsw-alias-file-diff-deleted-bg: ${tokens.diffDel};
  --dsw-alias-file-diff-deleted-gutter: ${tokens.diffDel};
  --dsw-alias-file-diff-deleted-marker: ${tokens.danger};
  --shiki-background: ${tokens.sunken};
  --shiki-foreground: ${tokens.fg};

  /* Scrollbars */
  --dsw-alias-scrollbar-bg-l1: ${tokens.line2};
  --dsw-alias-scrollbar-bg-l2: ${tokens.line2};
  --dsw-alias-scrollbar-hover-l1: ${tokens.fg3};
  --dsw-alias-scrollbar-hover-l2: ${tokens.fg3};
  --dsh-scrollbar-thumb: ${tokens.line2};
  --dsh-scrollbar-thumb-hover: ${tokens.fg3};
  --dsh-scrollbar-width: 6px;
}
`
}

/**
 * Minimalist full-application shell stylesheet (`dsh-sora-minimal-shell.css`).
 *
 * Strictly preserves all native Composer controls (`conversation.input.model`,
 * `conversation.input.permission`, `conversation.input.plan`) without applying
 * `transform`, `contain: paint`, or `overflow: hidden` on `[data-composer-card]`,
 * and enforces VDI software-rendering guardrails + a 760px unified reading axis.
 */
export const MINIMAL_SHELL_CSS = `
/* dsh-sora-minimal-shell.css — VDI-safe 760px minimalist shell for DSH v0.2.2-rc.5 */
html[data-dsh-theme] {
  --dsw-mask-blur: none;
  --dsw-menu-backdrop-filter: none;
  --dsh-content-font-size: 14px;
  --dsh-code-font-size: 13px;
  --dsw-font-markdown-base: 400 14px / 1.75 var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --dsw-font-markdown-base-font-size: 14px;
  --dsw-font-markdown-base-line-height: 1.75;
  --dsw-font-markdown-code-block: 400 13px / 20px var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  --dsw-font-markdown-code-block-font-size: 13px;
  --dsw-font-markdown-code-block-line-height: 20px;
}

html[data-dsh-theme] body {
  background-color: var(--dsh-bg, var(--dsw-alias-bg-base));
  color: var(--dsh-fg, var(--dsw-alias-label-primary));
  font-size: 13px;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

/* VDI software-rendering guardrails: globally eliminate backdrop-filter */
html[data-dsh-theme] *,
html[data-dsh-theme] *::before,
html[data-dsh-theme] *::after {
  -webkit-backdrop-filter: none !important;
  backdrop-filter: none !important;
}

/* Eliminate overlay/modal fade-in animations (prevents background VDI frozen alpha frames) */
html[data-dsh-theme] [role="dialog"],
html[data-dsh-theme] [role="dialog"] *,
html[data-dsh-theme] [role="alertdialog"],
html[data-dsh-theme] [role="presentation"] > div[aria-hidden="true"],
html[data-dsh-theme] [role="presentation"] > div[aria-hidden="true"]::after,
html[data-dsh-theme] [role="status"][class*="_mask"],
html[data-dsh-theme] [data-shortcut-modal="settings"],
html[data-dsh-theme] [data-menu-phase],
html[data-dsh-theme] [data-menu-phase] > *,
html[data-dsh-theme] [role="menu"],
html[data-dsh-theme] [role="listbox"],
html[data-dsh-theme] [role="tooltip"] {
  animation: none !important;
}

/* Eliminate continuous spin frame animations on VDI software renderer */
html[data-dsh-theme] [class*="_spinner"],
html[data-dsh-theme] [class*="spinnerMotion"],
html[data-dsh-theme] [class*="spinnerArc"],
html[data-dsh-theme] [class*="sendingSpinner"],
html[data-dsh-theme] [data-dsh-boot-spinner],
html[data-dsh-theme] [data-sending] svg,
html[data-dsh-theme] [class*="hero-fish"],
html[data-dsh-theme] [data-slot="conversation.hero.brand.mark"] svg {
  animation: none !important;
}

html[data-dsh-theme] [class*="spinnerArc"] {
  stroke-dasharray: 18 150;
  stroke-dashoffset: -3;
}

/* Explicit user motion-off mode: disable all transitions and animations immediately */
html[data-motion="off"],
html[data-motion="off"] *,
html[data-motion="off"] *::before,
html[data-motion="off"] *::after {
  animation: none !important;
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  transition: none !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  scroll-behavior: auto !important;
}

/* Header bar (preserve transparent frameless drag zone without stray 1px line on blank Hero) */
html[data-dsh-theme] header[data-window-drag]:not([class*="headerBlank"]) {
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1));
  background: var(--dsh-bg, var(--dsw-alias-bg-base));
}

html[data-dsh-theme] header[data-window-drag][class*="headerBlank"] {
  border-bottom: none;
  background: transparent;
}

/* Windows native hidden title bar (strictly gated by data-sora-win-titlebar) */
html[data-sora-win-titlebar="true"] header[data-window-drag],
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow,
html[data-sora-win-titlebar="true"] [data-dockkit-strip],
html[data-sora-win-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] {
  --app-region: drag;
  -webkit-app-region: drag;
}

html[data-sora-win-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] > * {
  --app-region: no-drag;
  -webkit-app-region: no-drag;
}

html[data-sora-win-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] > header,
html[data-sora-win-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] [data-window-drag] {
  --app-region: drag;
  -webkit-app-region: drag;
}

html[data-sora-win-titlebar="true"] header[data-window-drag] button,
html[data-sora-win-titlebar="true"] header[data-window-drag] a,
html[data-sora-win-titlebar="true"] header[data-window-drag] input,
html[data-sora-win-titlebar="true"] header[data-window-drag] select,
html[data-sora-win-titlebar="true"] header[data-window-drag] textarea,
html[data-sora-win-titlebar="true"] header[data-window-drag] [role="button"],
html[data-sora-win-titlebar="true"] header[data-window-drag] [role="tab"],
html[data-sora-win-titlebar="true"] header[data-window-drag] [role="menuitem"],
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow button,
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow a,
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow input,
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow select,
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow textarea,
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow [role="button"],
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow [role="tab"],
html[data-sora-win-titlebar="true"] .hHd-Xa_logoRow [role="menuitem"],
html[data-sora-win-titlebar="true"] [data-dockkit-strip] button,
html[data-sora-win-titlebar="true"] [data-dockkit-strip] a,
html[data-sora-win-titlebar="true"] [data-dockkit-strip] input,
html[data-sora-win-titlebar="true"] [data-dockkit-strip] select,
html[data-sora-win-titlebar="true"] [data-dockkit-strip] textarea,
html[data-sora-win-titlebar="true"] [data-dockkit-strip] [role="button"],
html[data-sora-win-titlebar="true"] [data-dockkit-strip] [role="tab"],
html[data-sora-win-titlebar="true"] [data-dockkit-strip] [role="menuitem"],
html[data-sora-win-titlebar="true"] [data-global-panel] button,
html[data-sora-win-titlebar="true"] [data-global-panel] a,
html[data-sora-win-titlebar="true"] [data-global-panel] input,
html[data-sora-win-titlebar="true"] [data-global-panel] select,
html[data-sora-win-titlebar="true"] [data-global-panel] textarea,
html[data-sora-win-titlebar="true"] [data-global-panel] [role="button"],
html[data-sora-win-titlebar="true"] [data-global-panel] [role="tab"],
html[data-sora-win-titlebar="true"] [data-global-panel] [role="menuitem"],
html[data-sora-win-titlebar="true"] [data-window-drag-exclude],
html[data-sora-win-titlebar="true"] .wSkVaW_headerLeading,
html[data-sora-win-titlebar="true"] .wSkVaW_headerActions,
html[data-sora-win-titlebar="true"] .wSkVaW_headerUtilities,
html[data-sora-win-titlebar="true"] .wSkVaW_headerCorner,
html[data-sora-win-titlebar="true"] [data-dockkit-strip-tabs] {
  --app-region: no-drag;
  -webkit-app-region: no-drag;
}

/* Windows top-right controls clearance across all 5 shell layouts */
html[data-sora-win-titlebar="true"] .pI_x6G_frame[data-rightbar-collapsed] header[data-window-drag] {
  padding-right: calc(var(--mygo-titlebar-inset-right, 0px) + 16px);
}

html[data-sora-win-titlebar="true"]:not([data-fullscreen]) .pI_x6G_frame[data-rightbar-collapsed] .wSkVaW_headerCorner::after {
  content: "";
  display: inline-block;
  width: 1px;
  height: 16px;
  margin-left: 8px;
  margin-right: 2px;
  background: var(--dsh-line, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24)));
  flex-shrink: 0;
  pointer-events: none;
}

html[data-sora-win-titlebar="true"] [data-dockkit-strip] {
  padding-right: calc(var(--mygo-titlebar-inset-right, 0px) + 8px);
}

html[data-sora-win-titlebar="true"] header.wSkVaW_headerBlank {
  min-height: var(--mygo-titlebar-height, 48px);
}

html[data-sora-win-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] {
  padding-top: var(--mygo-titlebar-height, 48px);
}

html[data-sora-win-titlebar="true"] .pI_x6G_frame[data-rightbar-collapsed] .pI_x6G_mainPanel[data-global-panel] > header,
html[data-sora-win-titlebar="true"] .pI_x6G_frame[data-rightbar-collapsed] .pI_x6G_mainPanel[data-global-panel] .dsh-fleet-header {
  padding-right: calc(var(--mygo-titlebar-inset-right, 0px) + 16px);
}

html[data-sora-win-titlebar="true"][data-fullscreen] .pI_x6G_frame[data-rightbar-collapsed] header[data-window-drag] {
  padding-right: 16px;
}

html[data-sora-win-titlebar="true"][data-fullscreen] [data-dockkit-strip] {
  padding-right: 8px;
}

html[data-sora-win-titlebar="true"][data-fullscreen] header.wSkVaW_headerBlank {
  min-height: 0;
}

html[data-sora-win-titlebar="true"][data-fullscreen] .pI_x6G_mainPanel[data-global-panel] {
  padding-top: 0;
}

html[data-sora-win-titlebar="true"][data-fullscreen] .pI_x6G_frame[data-rightbar-collapsed] .pI_x6G_mainPanel[data-global-panel] > header,
html[data-sora-win-titlebar="true"][data-fullscreen] .pI_x6G_frame[data-rightbar-collapsed] .pI_x6G_mainPanel[data-global-panel] .dsh-fleet-header {
  padding-right: 16px;
}

/* macOS native hidden title bar (strictly gated by data-sora-mac-titlebar; never relies on Electron data-platform) */
html[data-sora-mac-titlebar="true"] .hHd-Xa_logoRow .hHd-Xa_brand {
  display: none !important;
}

html[data-sora-mac-titlebar="true"] .hHd-Xa_root:not(.hHd-Xa_collapsed) .hHd-Xa_logoRow {
  height: max(44px, var(--mygo-titlebar-height, 44px));
  min-height: max(44px, var(--mygo-titlebar-height, 44px));
  margin: -6px calc(-1 * var(--dsh-sidebar-inline-padding, 8px)) 4px;
  padding: 0 12px 0 calc(var(--mygo-titlebar-inset-left, 70px) + 8px);
  align-items: center;
  justify-content: flex-end;
  --app-region: drag;
  -webkit-app-region: drag;
}

html[data-sora-mac-titlebar="true"][data-fullscreen] .hHd-Xa_root:not(.hHd-Xa_collapsed) .hHd-Xa_logoRow {
  padding-left: 12px;
}

/* Collapsed 56px narrow icon rail on macOS (non-Electron mode): reserve a transparent
   draggable top strip so rail icons start cleanly below native traffic lights;
   automatically collapses back in native fullscreen. */
html[data-sora-mac-titlebar="true"]:not([data-fullscreen]) .hHd-Xa_root.hHd-Xa_collapsed {
  position: relative;
  padding-top: max(44px, var(--mygo-titlebar-height, 44px));
}

html[data-sora-mac-titlebar="true"]:not([data-fullscreen]) .hHd-Xa_root.hHd-Xa_collapsed::before {
  content: "";
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: max(44px, var(--mygo-titlebar-height, 44px));
  background: transparent;
  --app-region: drag;
  -webkit-app-region: drag;
}

html[data-sora-mac-titlebar="true"]:not([data-fullscreen]) .pI_x6G_frame[data-sidebar-collapsed]:not([data-sidebar-drawer]) {
  --dsh-frame-leading-clearance: max(0px, calc(var(--mygo-titlebar-inset-left, 70px) - 56px + 16px));
}

html[data-sora-mac-titlebar="true"]:not([data-fullscreen]) .pI_x6G_frame[data-sidebar-drawer] {
  --dsh-frame-leading-clearance: calc(var(--mygo-titlebar-inset-left, 70px) + 48px);
}

html[data-sora-mac-titlebar="true"] .pI_x6G_leadingSeat,
html[data-sora-mac-titlebar="true"] .pI_x6G_frame[data-sidebar-drawer] .pI_x6G_leadingSeat {
  left: calc(var(--mygo-titlebar-inset-left, 70px) + 12px);
  top: calc((max(44px, var(--mygo-titlebar-height, 44px)) - 28px) / 2);
  --app-region: no-drag;
  -webkit-app-region: no-drag;
}

html[data-sora-mac-titlebar="true"][data-fullscreen] .pI_x6G_leadingSeat,
html[data-sora-mac-titlebar="true"][data-fullscreen] .pI_x6G_frame[data-sidebar-drawer] .pI_x6G_leadingSeat {
  left: 12px;
}

html[data-sora-mac-titlebar="true"] [data-window-drag],
html[data-sora-mac-titlebar="true"] .hHd-Xa_root:not(.hHd-Xa_collapsed) .hHd-Xa_logoRow,
html[data-sora-mac-titlebar="true"] [data-dockkit-strip],
html[data-sora-mac-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] {
  --app-region: drag;
  -webkit-app-region: drag;
}

html[data-sora-mac-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] {
  padding-top: max(44px, var(--mygo-titlebar-height, 44px));
}

html[data-sora-mac-titlebar="true"][data-fullscreen] .pI_x6G_mainPanel[data-global-panel] {
  padding-top: 0;
}

html[data-sora-mac-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] > * {
  --app-region: no-drag;
  -webkit-app-region: no-drag;
}

html[data-sora-mac-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] > header,
html[data-sora-mac-titlebar="true"] .pI_x6G_mainPanel[data-global-panel] [data-window-drag] {
  --app-region: drag;
  -webkit-app-region: drag;
}

html[data-sora-mac-titlebar="true"] [data-window-drag] button,
html[data-sora-mac-titlebar="true"] [data-window-drag] a,
html[data-sora-mac-titlebar="true"] [data-window-drag] input,
html[data-sora-mac-titlebar="true"] [data-window-drag] select,
html[data-sora-mac-titlebar="true"] [data-window-drag] textarea,
html[data-sora-mac-titlebar="true"] [data-window-drag] [role="button"],
html[data-sora-mac-titlebar="true"] [data-window-drag] [role="tab"],
html[data-sora-mac-titlebar="true"] [data-window-drag] [role="menuitem"],
html[data-sora-mac-titlebar="true"] .hHd-Xa_logoRow button,
html[data-sora-mac-titlebar="true"] .hHd-Xa_logoRow a,
html[data-sora-mac-titlebar="true"] .hHd-Xa_logoRow [role="button"],
html[data-sora-mac-titlebar="true"] [data-dockkit-strip] button,
html[data-sora-mac-titlebar="true"] [data-dockkit-strip] a,
html[data-sora-mac-titlebar="true"] [data-dockkit-strip] input,
html[data-sora-mac-titlebar="true"] [data-dockkit-strip] select,
html[data-sora-mac-titlebar="true"] [data-dockkit-strip] textarea,
html[data-sora-mac-titlebar="true"] [data-dockkit-strip] [role="button"],
html[data-sora-mac-titlebar="true"] [data-dockkit-strip] [role="tab"],
html[data-sora-mac-titlebar="true"] [data-dockkit-strip] [role="menuitem"],
html[data-sora-mac-titlebar="true"] [data-global-panel] button,
html[data-sora-mac-titlebar="true"] [data-global-panel] a,
html[data-sora-mac-titlebar="true"] [data-global-panel] input,
html[data-sora-mac-titlebar="true"] [data-global-panel] select,
html[data-sora-mac-titlebar="true"] [data-global-panel] textarea,
html[data-sora-mac-titlebar="true"] [data-global-panel] [role="button"],
html[data-sora-mac-titlebar="true"] [data-global-panel] [role="tab"],
html[data-sora-mac-titlebar="true"] [data-global-panel] [role="menuitem"],
html[data-sora-mac-titlebar="true"] [data-window-drag-exclude],
html[data-sora-mac-titlebar="true"] .wSkVaW_headerLeading,
html[data-sora-mac-titlebar="true"] .wSkVaW_headerActions,
html[data-sora-mac-titlebar="true"] .wSkVaW_headerUtilities,
html[data-sora-mac-titlebar="true"] .wSkVaW_headerCorner,
html[data-sora-mac-titlebar="true"] [data-dockkit-strip-tabs] {
  --app-region: no-drag;
  -webkit-app-region: no-drag;
}

/* Lock solid opaque skin surfaces on macOS (overrides upstream transparent/vibrancy Electron styles) */
html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]),
html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) body,
html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .pI_x6G_frame {
  background: var(--dsh-bg, var(--dsw-alias-bg-base));
}

html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .pI_x6G_frame:not([data-sidebar-drawer]) .pI_x6G_sidebarCol,
html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .pI_x6G_sidebarCol,
html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .hHd-Xa_root {
  background: var(--dsw-specific-sidebar-fill, var(--dsh-side));
}

html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .hHd-Xa_root:not([role="dialog"]) .hHd-Xa_newSession {
  background: var(--dsw-alias-button-elevated-fill, var(--dsh-raised));
}

html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .hHd-Xa_root:not([role="dialog"]) .hHd-Xa_newSession:hover {
  background: var(--dsw-alias-button-floating-hover, var(--dsh-hover));
}

html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .hHd-Xa_root:not([role="dialog"]).hHd-Xa_collapsed .hHd-Xa_newSession {
  background: transparent;
}

html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .hHd-Xa_root:not([role="dialog"]).hHd-Xa_collapsed .hHd-Xa_newSession:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsh-hover));
}

html[data-sora-mac-titlebar="true"] header.wSkVaW_headerBlank {
  min-height: max(44px, var(--mygo-titlebar-height, 44px));
  border-bottom: none;
}

html[data-sora-mac-titlebar="true"][data-fullscreen] header.wSkVaW_headerBlank {
  min-height: 0;
}

/* 760px unified reading axis & Composer alignment (preserving md-table-wide and embeddedBody sub-sessions) */
html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) {
  --dsh-chat-content-width: 760px !important;
  --dsh-composer-card-max-width: 760px !important;
  --dsh-composer-side-clearance: 28px;
  --dsh-table-max-width: 1160px;
}

html[data-dsh-theme][data-reading-width="wide"] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) {
  --dsh-chat-content-width: 1040px !important;
  --dsh-composer-card-max-width: 1040px !important;
  --dsh-composer-side-clearance: 28px;
  --dsh-table-max-width: 1280px;
}

html[data-dsh-theme][data-reading-width="full"] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) {
  --dsh-chat-content-width: 100% !important;
  --dsh-composer-card-max-width: 100% !important;
  --dsh-composer-side-clearance: 24px;
  --dsh-table-max-width: 100cqw;
}

html[data-dsh-theme][data-reading-width-custom="true"] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) {
  --dsh-chat-content-width: var(--dsh-reading-axis-px, 760px) !important;
  --dsh-composer-card-max-width: var(--dsh-reading-axis-px, 760px) !important;
  --dsh-composer-side-clearance: 28px;
  --dsh-table-max-width: max(1160px, var(--dsh-reading-axis-px, 760px));
}

/* Neutralize ConversationWidthControls drag handles so inline width prefs cannot desync the 760px axis */
html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) > [data-width-handle] {
  pointer-events: none;
  visibility: hidden;
  opacity: 0;
}

/* Symmetric scrollbar gutter keeps scrolling prose & sticky composer dead-aligned,
   excluding nested embeddedBody sub-sessions even when rendered inside the primary chat region */
html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) [data-conversation-scroll]:not([class*="embeddedBody"]):not([class*="embeddedBody"] *) {
  scrollbar-gutter: stable both-edges;
  margin-right: 0;
}

/* Align primary chat flow horizontal padding to the exact 28px side clearance,
   strictly excluding nested step-process groups ([data-step-process-content]) and embedded bodies */
html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) [data-conversation-scroll]:not([class*="embeddedBody"]):not([class*="embeddedBody"] *) :not([data-step-process-body]):not([class*="embeddedBody"]):not([class*="embeddedBody"] *):has(> [data-chat-flow]:not([data-step-process-content])) {
  padding-left: var(--dsh-composer-side-clearance, 28px);
  padding-right: var(--dsh-composer-side-clearance, 28px);
  container-type: inline-size;
}

/* Markdown tables: natural cell wrapping, readable min-widths, & centered breakout beyond 760px */
html[data-dsh-theme] [data-chat-flow] [class*="markdown"]:not([class*="compact"]) [class*="tableScroll"] {
  overflow-x: auto;
  padding-bottom: 0;
  overscroll-behavior-x: contain;
}

html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) [data-chat-flow]:not([data-step-process-content]) [class*="markdown"]:not([class*="compact"]) > [class*="tableScroll"] {
  --dsh-table-box-width: max(100%, min(var(--dsh-table-max-width, 1160px), 100cqw));
  box-sizing: border-box;
  width: var(--dsh-table-box-width);
  max-width: none;
  margin-left: calc((100% - var(--dsh-table-box-width)) / 2);
  margin-right: calc((100% - var(--dsh-table-box-width)) / 2);
  padding-left: 0;
  padding-right: 0;
  position: relative;
}

html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) [data-chat-flow]:not([data-step-process-content]) [class*="markdown"]:not([class*="compact"]) > [class*="tableScroll"] > table {
  width: auto;
  min-width: min(var(--dsh-chat-content-width, 760px), 100%);
  max-width: none;
  margin: 0 auto;
}

html[data-dsh-theme] [data-chat-flow] [class*="markdown"]:not([class*="compact"]) [class*="tableScroll"] th {
  max-width: none;
  min-width: 84px;
  padding: 8px 12px;
  line-height: 1.5;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: keep-all;
  vertical-align: bottom;
}

html[data-dsh-theme] [data-chat-flow] [class*="markdown"]:not([class*="compact"]) [class*="tableScroll"] td {
  max-width: none;
  min-width: 80px;
  padding: 8px 12px;
  line-height: 1.55;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: break-word;
  vertical-align: top;
}

html[data-dsh-theme] [data-chat-flow] [class*="markdown"]:not([class*="compact"]) [class*="tableScroll"] th:first-child,
html[data-dsh-theme] [data-chat-flow] [class*="markdown"]:not([class*="compact"]) [class*="tableScroll"] td:first-child {
  min-width: 96px;
  padding-left: 12px;
}

html[data-dsh-theme] [data-chat-flow] [class*="markdown"]:not([class*="compact"]) [class*="tableScroll"] th:last-child,
html[data-dsh-theme] [data-chat-flow] [class*="markdown"]:not([class*="compact"]) [class*="tableScroll"] td:last-child {
  padding-right: 12px;
}

html[data-dsh-theme] [data-chat-flow] [class*="markdown"]:not([class*="compact"]) [class*="tableScroll"] table code {
  display: inline;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}

/* Calibrate Trajectory / overlay views where composerSeat is position:absolute */
html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) [data-conversation-scroll]:not([class*="embeddedBody"]):not([class*="embeddedBody"] *):has([data-conversation-composer-overlay]) {
  scrollbar-gutter: auto;
}

html[data-dsh-theme] [data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"]) [data-conversation-scroll]:not([class*="embeddedBody"]):not([class*="embeddedBody"] *):has([data-conversation-composer-overlay]) > [data-composer-seat] {
  left: var(--dsh-scrollbar-width, 6px);
  right: var(--dsh-scrollbar-width, 6px);
}

/* Reading prose integer-pixel typography (14px / 1.75) */
html[data-dsh-theme] [data-chat-flow] {
  font-size: 14px;
  line-height: 1.75;
}

/* User message bubble exact target & directional corner radius */
html[data-dsh-theme] [data-chat-flow-kind="user"] [data-message-bubble] {
  border-radius: 14px 14px 4px 14px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1));
  background: var(--dsw-specific-bubble, var(--dsh-sunken));
}

/* Code blocks: compact header (<= 32px), 13px/20px monospace, >= 40px line-number gutter */
html[data-dsh-theme] .md-code-block {
  border-radius: 10px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1));
  background: var(--dsh-sunken, var(--dsw-alias-markdown-code-block));
}

html[data-dsh-theme] .md-code-block [data-code-block-banner],
html[data-dsh-theme] [data-diff] [data-code-block-banner] {
  min-height: 28px;
  max-height: 32px;
  height: 32px;
  box-sizing: border-box;
  padding: 0 12px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1));
  background: var(--dsh-side, var(--dsw-alias-markdown-code-block-banner));
  border-top-left-radius: 9px;
  border-top-right-radius: 9px;
  font-variant-numeric: tabular-nums;
}

html[data-dsh-theme] .md-code-block pre,
html[data-dsh-theme] .md-code-block code {
  font-size: 13px;
  line-height: 20px;
}

html[data-dsh-theme] .md-code-block pre.shiki.css-variables {
  background: transparent !important;
}

html[data-dsh-theme] .md-code-block[data-line-numbers] {
  --dsh-code-gutter-width: max(40px, calc(var(--dsl-code-block-line-number-width, 2ch) + 16px));
}

html[data-dsh-theme] .md-code-block[data-line-numbers] pre code > .line {
  padding-inline-start: calc(var(--dsh-code-gutter-width, 40px) + 12px);
}

html[data-dsh-theme] .md-code-block[data-line-numbers] pre code > .line::before {
  width: var(--dsh-code-gutter-width, 40px);
  padding-inline-end: 10px;
  box-sizing: border-box;
  border-right: 1px solid var(--dsh-line, var(--dsw-alias-border-l1));
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary));
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 12px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  text-align: right;
  user-select: none;
}

/* Tool inline DiffBlock: unified +/- symbol column & --diff-add / --diff-del surfaces */
html[data-dsh-theme] [data-diff] {
  border-radius: 10px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1));
  background: var(--dsh-sunken, var(--dsw-alias-markdown-code-block));
}

html[data-dsh-theme] [data-diff] [class*="_line"] {
  position: relative;
  padding-inline: 36px 14px;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 13px;
  line-height: 20px;
}

html[data-dsh-theme] [data-diff] [class*="_add"] {
  background: var(--diff-add, var(--dsh-diff-add));
  color: var(--dsh-fg, var(--dsw-alias-label-primary));
  box-shadow: inset 2px 0 0 var(--dsh-ok, var(--dsw-alias-state-success-primary));
}

html[data-dsh-theme] [data-diff] [class*="_del"] {
  background: var(--diff-del, var(--dsh-diff-del));
  color: var(--dsh-fg, var(--dsw-alias-label-primary));
  box-shadow: inset 2px 0 0 var(--dsh-danger, var(--dsw-alias-state-error-primary));
}

html[data-dsh-theme] [data-diff] [class*="_add"]::before,
html[data-dsh-theme] [data-diff] [class*="_del"]::before,
html[data-dsh-theme] [data-diff] [class*="_context"]::before {
  position: absolute;
  inset-inline-start: 0;
  width: 28px;
  text-align: center;
  font-weight: 600;
  user-select: none;
}

html[data-dsh-theme] [data-diff] [class*="_add"]::before {
  content: "+";
  color: var(--dsh-ok, var(--dsw-alias-state-success-primary));
}

html[data-dsh-theme] [data-diff] [class*="_del"]::before {
  content: "\\2212";
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary));
}

html[data-dsh-theme] [data-diff] [class*="_context"]::before {
  content: "";
}

/* Floating 14px minimalist Composer — NEVER clips/transforms/hides native model, reasoning_effort, or permission selectors */
html[data-dsh-theme] [data-composer-seat][data-conversation-region="composer"] {
  z-index: 9;
}

html[data-dsh-theme] [data-composer-card] {
  border-radius: 14px;
  border: 1px solid var(--line-2, var(--dsh-line-2, var(--dsw-alias-border-l3)));
  background: var(--raised, var(--dsh-raised, var(--dsw-specific-input-major)));
  box-shadow: none;
  overflow: visible;
}

html[data-dsh-theme] [data-composer-card]:focus-within {
  border-color: var(--accent, var(--dsh-accent, var(--dsw-alias-state-business-primary)));
  box-shadow: 0 0 0 3px var(--accent-soft, var(--dsh-accent-soft));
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
html[data-dsh-theme] ::selection {
  background: var(--dsh-accent-soft, color-mix(in srgb, var(--dsh-accent, #2f5bd8) 24%, transparent));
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
  background: var(--dsh-line-2, rgba(128, 128, 128, 0.28));
  border-radius: 999px;
}

html[data-dsh-theme] ::-webkit-scrollbar-thumb:hover {
  background: var(--dsh-fg-3, rgba(128, 128, 128, 0.45));
}

/* "Hold to peek entire UI" — strictly scoped to Settings modal & its backdrop only.
   Transition is disabled whenever html[data-motion="off"] is active. */
html[data-dsh-peek-shell="true"] body > div[role="presentation"]:has(> [data-shortcut-modal="settings"]) > div[aria-hidden="true"],
html[data-dsh-peek-shell="true"] [data-shortcut-modal="settings"] {
  opacity: 0.06 !important;
  backdrop-filter: none !important;
}

html:not([data-motion="off"])[data-dsh-peek-shell="true"] body > div[role="presentation"]:has(> [data-shortcut-modal="settings"]) > div[aria-hidden="true"],
html:not([data-motion="off"])[data-dsh-peek-shell="true"] [data-shortcut-modal="settings"] {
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
`

/**
 * Custom offline background image layer & dual-mode readability guardrails.
 * Injected AFTER theme variable rules (`dsh-sora-offline-theme-css`) and with
 * higher specificity (`html[data-platform="darwin"][data-dsh-theme][data-dsh-bg="custom"] body[data-ds-dark-theme]`)
 * so `color-mix()` surface translucency strictly wins over solid theme variables
 * across light, dark, and macOS Darwin modes.
 * Never sets z-index on #root and never touches [data-composer-card] transform/contain/overflow.
 */
export const CUSTOM_BACKGROUND_CSS = `
/* dsh-sora-custom-bg-override.css — injected after theme tokens so surface translucency wins */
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

html[data-dsh-theme][data-dsh-bg="custom"],
html[data-dsh-theme][data-dsh-bg="custom"] body,
html[data-dsh-theme][data-dsh-bg="custom"] body[data-ds-dark-theme],
html[data-platform="darwin"][data-dsh-theme][data-dsh-bg="custom"] body,
html[data-platform="darwin"][data-dsh-theme][data-dsh-bg="custom"] body[data-ds-dark-theme] {
  --dsw-alias-bg-base: color-mix(in srgb, var(--dsh-bg) calc(var(--dsh-bg-surface-alpha, 0.88) * 100%), transparent);
  --dsw-specific-sidebar-fill: color-mix(in srgb, var(--dsh-bg-elevated) calc(min(0.96, var(--dsh-bg-surface-alpha, 0.88) + 0.04) * 100%), transparent);
  --dsw-specific-sidebar-tint: color-mix(in srgb, var(--dsh-bg-elevated) calc(min(0.96, var(--dsh-bg-surface-alpha, 0.88) + 0.04) * 100%), transparent);
  --dsw-specific-sidebar-wash-top: color-mix(in srgb, var(--dsh-bg-elevated) calc(min(0.96, var(--dsh-bg-surface-alpha, 0.88) + 0.04) * 100%), transparent);
  --dsw-specific-sidebar-wash-bottom: color-mix(in srgb, var(--dsh-bg-elevated) calc(min(0.96, var(--dsh-bg-surface-alpha, 0.88) + 0.04) * 100%), transparent);
  --dsw-specific-input-major: color-mix(in srgb, var(--dsh-raised) calc(max(0.92, var(--dsh-bg-surface-alpha, 0.88)) * 100%), transparent);
  --dsw-alias-markdown-code-block: color-mix(in srgb, var(--dsh-code-bg) calc(max(0.92, var(--dsh-bg-surface-alpha, 0.88)) * 100%), transparent);
  /* Modals, settings, dropdown menus, hovercards, and tooltips remain 100% solid */
  --dsw-alias-bg-overlay: var(--dsh-raised);
  --dsw-specific-menu: var(--dsh-raised);
  --dsw-menu-surface-fill: var(--dsh-raised);
  --dsw-alias-hovercard-bg: var(--dsh-raised);
  --dsw-alias-settings-card-fill: var(--dsh-raised);
}

html[data-dsh-theme][data-dsh-bg="custom"] header[data-window-drag]:not([class*="headerBlank"]) {
  background: color-mix(in srgb, var(--dsh-bg) calc(var(--dsh-bg-surface-alpha, 0.88) * 100%), transparent);
}

html[data-dsh-theme][data-dsh-bg="custom"] .md-code-block {
  background: color-mix(in srgb, var(--dsh-code-bg) calc(max(0.92, var(--dsh-bg-surface-alpha, 0.88)) * 100%), transparent);
}

html[data-dsh-theme][data-dsh-bg="custom"] [data-chat-flow-kind="user"] [data-message-bubble] {
  background: color-mix(in srgb, var(--dsw-specific-bubble) calc(max(0.92, var(--dsh-bg-surface-alpha, 0.88)) * 100%), transparent);
}

html[data-dsh-theme][data-dsh-bg="custom"] [data-shortcut-modal="settings"],
html[data-dsh-theme][data-dsh-bg="custom"] [role="dialog"],
html[data-dsh-theme][data-dsh-bg="custom"] [role="menu"],
html[data-dsh-theme][data-dsh-bg="custom"] [role="listbox"],
html[data-dsh-theme][data-dsh-bg="custom"] [role="tooltip"] {
  --dsw-alias-bg-base: var(--dsh-bg);
  --dsw-alias-bg-layer-1: var(--dsh-side);
  --dsw-alias-bg-layer-2: var(--dsh-raised);
}

@media (prefers-reduced-transparency: reduce) {
  html[data-dsh-bg="custom"] body::before {
    opacity: 0 !important;
    filter: none !important;
  }
  html[data-dsh-theme][data-dsh-bg="custom"],
  html[data-dsh-theme][data-dsh-bg="custom"] body,
  html[data-dsh-theme][data-dsh-bg="custom"] body[data-ds-dark-theme],
  html[data-platform="darwin"][data-dsh-theme][data-dsh-bg="custom"] body,
  html[data-platform="darwin"][data-dsh-theme][data-dsh-bg="custom"] body[data-ds-dark-theme] {
    --dsw-alias-bg-base: var(--dsh-bg);
    --dsw-specific-sidebar-fill: var(--dsh-side);
    --dsw-specific-sidebar-tint: var(--dsh-side);
    --dsw-specific-sidebar-wash-top: var(--dsh-side);
    --dsw-specific-sidebar-wash-bottom: var(--dsh-side);
    --dsw-specific-input-major: var(--dsh-raised);
    --dsw-alias-markdown-code-block: var(--dsh-code-bg);
  }
}
`

export function renderBuiltinThemeCss(theme: BuiltinThemeDefinition): string {
  return renderPaletteVariablesCss(theme.id, theme.tokens)
}

export function renderAllBuiltinThemesCss(): string {
  return `${MINIMAL_SHELL_CSS}\n${BUILTIN_THEMES.map(renderBuiltinThemeCss).join('\n')}\n${CUSTOM_BACKGROUND_CSS}`
}

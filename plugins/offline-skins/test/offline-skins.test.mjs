import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test, { describe, it } from 'node:test'

import {
  API_BACKGROUND_CURRENT_PATH,
  API_BACKGROUND_PATH,
  API_CATALOG_PATH,
  API_STATE_PATH,
  BG_LEGACY_OPACITY_MAX,
  BG_OPACITY_MAX,
  BUILTIN_THEMES,
  CUSTOM_BACKGROUND_CSS,
  CUSTOM_THEME_ID,
  MAX_LOCAL_JSON_SKIN_BYTES,
  MAX_LOCAL_SKIN_CANDIDATES,
  MAX_SKIPPED_FILES,
  MAX_STATE_BODY_BYTES,
  MINIMAL_SHELL_CSS,
  OLED_FLOOR_TOKENS,
  OfflineSkinsStateStore,
  QUICK_ACCENT_PRESETS,
  READING_WIDTH_OPTIONS,
  REMOVED_LEGACY_IMAGE_SKINS,
  STATE_FILENAME,
  apply as applyHost,
  atomicWriteJsonFile,
  contrastRatio,
  derivePaletteTokens,
  detectImageMagic,
  getBuiltinThemeById,
  hexToOklch,
  mixOklab,
  parseHex,
  pickAccentFg,
  readBoundedHandle,
  readBoundedJsonBody,
  readBoundedSkinFile,
  relativeLuminance,
  renderAllBuiltinThemesCss,
  resolveMigratedThemeId,
  resolveQuickAccent,
  scanLocalJsonThemes,
  validateAppearanceStateUpdate,
  validatePaletteContrast,
  wcagGrade,
} from '../src/index.ts'
import {
  CONTEXT_METER_EVENT_NAME,
  CONTEXT_METER_SETTING_ID,
  CONTEXT_METER_SETTING_ORDER,
  CONTEXT_METER_STORAGE_KEY,
  CUSTOM_BG_STYLE_ELEMENT_ID,
  LEGACY_STORAGE_KEY_V1,
  MOTION_EVENT_NAME,
  MOTION_SETTING_ID,
  MOTION_SETTING_ORDER,
  MOTION_STORAGE_KEY,
  OFFLINE_SKINS_MESSAGES,
  READING_WIDTH_AXIS_CSS_VAR,
  READING_WIDTH_EVENT_NAME,
  READING_WIDTH_MAX_PX,
  READING_WIDTH_MIN_PX,
  READING_WIDTH_PX_STORAGE_KEY,
  READING_WIDTH_RAIL_CSS,
  READING_WIDTH_RAIL_STYLE_ID,
  READING_WIDTH_RAIL_WIRED_ATTR,
  READING_WIDTH_STATE_EVENT_NAME,
  READING_WIDTH_STORAGE_KEY,
  SETTINGS_SECTION_ID,
  SHELL_STYLE_ELEMENT_ID,
  STORAGE_KEY_V2,
  TABLE_EXPAND_CSS,
  TABLE_EXPAND_WIRED_ATTR,
  THEME_STYLE_ELEMENT_ID,
  UI_CSS,
  __resetOfflineSkinsSyncStateForTest,
  apply as applyClient,
  applyBuiltinTheme,
  applyCustomBackgroundToDocument,
  applyCustomPalette,
  applyMotionPreferenceToDocument,
  applyReadingWidthToDocument,
  computeReadingWidthRailGeometry,
  findMatchingBuiltinTheme,
  formatReadingWidthDragBadge,
  normalizeReadingWidthPx,
  readReadingWidthPxPreference,
  readReadingWidthState,
  resolveDraggedReadingWidth,
  subscribeReadingWidthState,
  writeReadingWidthState,
  isActivePaletteResolved,
  normalizeContextMeterMode,
  normalizeMotionPreference,
  normalizeReadingWidth,
  readActiveBrandName,
  readContextMeterMode,
  readMotionPreference,
  readReadingWidthPreference,
  readStoredAppearance,
  resolveActiveCorePalette,
  resolveRenderablePaletteTokens,
  sameCorePalette,
  subscribeContextMeterMode,
  subscribeMotionPreference,
  subscribeReadingWidthPreference,
  writeContextMeterMode,
  writeMotionPreference,
  writeReadingWidthPreference,
} from '../src/client/index.ts'

function createMockDocument() {
  const attrs = new Map()
  const bodyAttrs = new Map()
  const styleProps = new Map()
  const elementsById = new Map()
  let themeMeta = null
  return {
    documentElement: {
      style: {
        setProperty(k, v) {
          styleProps.set(k, String(v))
        },
        removeProperty(k) {
          styleProps.delete(k)
        },
        getPropertyValue(k) {
          return styleProps.get(k) ?? ''
        },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v))
      },
      removeAttribute(k) {
        attrs.delete(k)
      },
      getAttribute(k) {
        return attrs.get(k) ?? null
      },
    },
    body: {
      toggleAttribute(k, force) {
        if (force) bodyAttrs.set(k, '')
        else bodyAttrs.delete(k)
        return Boolean(force)
      },
      setAttribute(k, v) {
        bodyAttrs.set(k, String(v))
      },
      removeAttribute(k) {
        bodyAttrs.delete(k)
      },
      hasAttribute(k) {
        return bodyAttrs.has(k)
      },
    },
    head: {
      _children: [],
      appendChild(node) {
        this._children.push(node)
        if (node.id) elementsById.set(node.id, node)
        if (node.tag === 'meta' && node.attrs.get('name') === 'theme-color') {
          themeMeta = node
        }
        return node
      },
    },
    getElementById(id) {
      return elementsById.get(id) ?? null
    },
    querySelector(sel) {
      if (sel === 'meta[name="theme-color"]') return themeMeta
      return null
    },
    createElement(tag) {
      const nodeAttrs = new Map()
      return {
        tag,
        id: '',
        textContent: '',
        attrs: nodeAttrs,
        setAttribute(k, v) {
          nodeAttrs.set(k, String(v))
        },
        getAttribute(k) {
          return nodeAttrs.get(k) ?? null
        },
      }
    },
  }
}

describe('10 WCAG builtin pure-CSS themes & OKLab 9-token derivation', () => {
  it('provides exactly 10 benchmark themes (4 light + 6 dark) passing WCAG AA contrast', () => {
    assert.equal(BUILTIN_THEMES.length, 10)
    const lights = BUILTIN_THEMES.filter((t) => t.appearance === 'light')
    const darks = BUILTIN_THEMES.filter((t) => t.appearance === 'dark')
    assert.equal(lights.length, 4)
    assert.equal(darks.length, 6)

    const expectedIds = [
      'light-default',
      'latte',
      'solarized-light',
      'gruvbox-light',
      'dark-default',
      'mocha',
      'nord',
      'tokyo-night',
      'dracula',
      'oled',
    ]
    assert.deepEqual(
      BUILTIN_THEMES.map((t) => t.id),
      expectedIds,
    )

    for (const theme of BUILTIN_THEMES) {
      const fgBg = contrastRatio(theme.tokens.fg, theme.tokens.bg)
      const fg2Bg = contrastRatio(theme.tokens.fg2, theme.tokens.bg)
      const fg2Side = contrastRatio(theme.tokens.fg2, theme.tokens.side)
      const fg3Bg = contrastRatio(theme.tokens.fg3, theme.tokens.bg)
      const fg3Side = contrastRatio(theme.tokens.fg3, theme.tokens.side)
      const accentBtn = contrastRatio(theme.tokens.accentFg, theme.tokens.accent)
      const accentBg = contrastRatio(theme.tokens.accent, theme.tokens.bg)
      const accentTextBg = contrastRatio(theme.tokens.accentText, theme.tokens.bg)
      assert.ok(fgBg >= 4.5, `${theme.id} fg/bg contrast ${fgBg.toFixed(2)} < 4.5`)
      assert.ok(fg2Bg >= 4.5, `${theme.id} fg2/bg contrast ${fg2Bg.toFixed(2)} < 4.5`)
      assert.ok(fg2Side >= 4.5, `${theme.id} fg2/side contrast ${fg2Side.toFixed(2)} < 4.5`)
      assert.ok(fg3Bg >= 3.0, `${theme.id} fg3/bg contrast ${fg3Bg.toFixed(2)} < 3.0`)
      assert.ok(fg3Side >= 3.0, `${theme.id} fg3/side contrast ${fg3Side.toFixed(2)} < 3.0`)
      assert.ok(accentBtn >= 4.5, `${theme.id} accentFg/accent contrast ${accentBtn.toFixed(2)} < 4.5`)
      assert.ok(accentBg >= 3.0, `${theme.id} accent/bg contrast ${accentBg.toFixed(2)} < 3.0`)
      assert.ok(accentTextBg >= 4.5, `${theme.id} accentText/bg contrast ${accentTextBg.toFixed(2)} < 4.5`)
    }
  })

  it('uses exact hand-tuned tokens for flagship light-default (纸墨白) and dark-default (石墨黑)', () => {
    const paper = getBuiltinThemeById('light-default')
    assert.ok(paper)
    assert.equal(paper.flagship, true)
    assert.equal(paper.tokens.bg, '#fbfbf9')
    assert.equal(paper.tokens.side, '#f3f2ef')
    assert.equal(paper.tokens.bgElevated, '#f3f2ef')
    assert.equal(paper.tokens.raised, '#ffffff')
    assert.equal(paper.tokens.sunken, '#f5f4f1')
    assert.equal(paper.tokens.hover, '#eae9e5')
    assert.equal(paper.tokens.active, '#e2e1dc')
    assert.equal(paper.tokens.line, '#e6e4df')
    assert.equal(paper.tokens.line2, '#d4d2cc')
    assert.equal(paper.tokens.fg, '#1c1b19')
    assert.equal(paper.tokens.fg2, '#5c5a54')
    assert.equal(paper.tokens.fg3, '#8c8a83')
    assert.equal(paper.tokens.accent, '#2f5bd8')
    assert.equal(paper.tokens.accentFg, '#ffffff')
    assert.equal(paper.tokens.accentSoft, '#e9eefb')
    assert.equal(paper.tokens.ok, '#2f7d4f')
    assert.equal(paper.tokens.warn, '#9a5b07')
    assert.equal(paper.tokens.danger, '#c0392f')

    const graphite = getBuiltinThemeById('dark-default')
    assert.ok(graphite)
    assert.equal(graphite.flagship, true)
    assert.equal(graphite.tokens.bg, '#161618')
    assert.equal(graphite.tokens.side, '#111113')
    assert.equal(graphite.tokens.bgElevated, '#111113')
    assert.equal(graphite.tokens.raised, '#1d1d20')
    assert.equal(graphite.tokens.sunken, '#0e0e10')
    assert.equal(graphite.tokens.hover, '#1e1e22')
    assert.equal(graphite.tokens.active, '#28282d')
    assert.equal(graphite.tokens.line, '#29292e')
    assert.equal(graphite.tokens.line2, '#38383e')
    assert.equal(graphite.tokens.fg, '#ececee')
    assert.equal(graphite.tokens.fg2, '#a5a5ad')
    assert.equal(graphite.tokens.fg3, '#71717a')
    assert.equal(graphite.tokens.accent, '#8aa6ff')
    assert.equal(graphite.tokens.accentFg, '#0c1022')
    assert.equal(graphite.tokens.accentSoft, '#1d2440')
    assert.equal(graphite.tokens.ok, '#6fca93')
    assert.equal(graphite.tokens.warn, '#e6b05a')
    assert.equal(graphite.tokens.danger, '#f07a72')

    // applyBuiltinTheme preserves flagship hand-tuned tokens directly (e.g. dark-default accentFg #0c1022)
    const doc = createMockDocument()
    const appliedDark = applyBuiltinTheme(doc, 'dark-default')
    assert.equal(appliedDark.tokens.accentFg, '#0c1022')
    assert.equal(appliedDark.tokens.raised, '#1d1d20')
    assert.ok(doc.getElementById('dsh-sora-offline-theme-css').textContent.includes('--accent-fg: #0c1022'))
    const appliedLight = applyBuiltinTheme(doc, 'light-default')
    assert.equal(appliedLight.tokens.bg, '#fbfbf9')
    assert.equal(appliedLight.tokens.accentSoft, '#e9eefb')
  })

  it('enforces OLED pure-black lower-bound floors and OKLab derivation rules', () => {
    const oled = derivePaletteTokens({
      appearance: 'dark',
      bg: '#000000',
      bgElevated: '#0c0c0e',
      fg: '#ededed',
      accent: '#5e95ff',
    })
    assert.ok(relativeLuminance(oled.bg) < 0.005)
    const assertGeHex = (actual, floor, label) => {
      const a = parseHex(actual)
      const f = parseHex(floor)
      assert.ok(
        a.r >= f.r && a.g >= f.g && a.b >= f.b,
        `OLED ${label} (${actual}) fell below floor ${floor}`,
      )
    }
    assertGeHex(oled.raised, OLED_FLOOR_TOKENS.raised, 'raised')
    assertGeHex(oled.sunken, OLED_FLOOR_TOKENS.sunken, 'sunken')
    assertGeHex(oled.line, OLED_FLOOR_TOKENS.line, 'line')
    assertGeHex(oled.line2, OLED_FLOOR_TOKENS.line2, 'line2')
    assertGeHex(oled.hover, OLED_FLOOR_TOKENS.hover, 'hover')
    assertGeHex(oled.active, OLED_FLOOR_TOKENS.active, 'active')
    assert.equal(oled.raised, '#111113')
    assert.equal(oled.sunken, '#070708')
    assert.equal(oled.line, '#232327')
    assert.equal(oled.line2, '#323238')
    assert.equal(oled.hover, '#18181b')
    assert.equal(oled.active, '#222226')
    assert.ok(contrastRatio(oled.fg2, oled.bg) >= 4.5)
    assert.ok(contrastRatio(oled.fg3, oled.bg) >= 3.0)

    // Non-OLED dark theme uses exact OKLab mixing ratios
    const mocha = derivePaletteTokens({
      appearance: 'dark',
      bg: '#1e1e2e',
      bgElevated: '#181825',
      fg: '#cdd6f4',
      accent: '#cba6f7',
    })
    assert.equal(mocha.raised, mixOklab('#1e1e2e', '#cdd6f4', 0.05))
    assert.equal(mocha.sunken, mixOklab('#1e1e2e', '#000000', 0.25))
    assert.equal(mocha.hover, mixOklab('#181825', '#cdd6f4', 0.065))
    assert.equal(mocha.active, mixOklab('#181825', '#cdd6f4', 0.11))
    assert.equal(mocha.line, mixOklab('#1e1e2e', '#cdd6f4', 0.12))
    assert.equal(mocha.line2, mixOklab('#1e1e2e', '#cdd6f4', 0.19))
    assert.equal(mocha.accentSoft, mixOklab('#1e1e2e', '#cba6f7', 0.17))
    assert.equal(mocha.diffAdd, mixOklab(mocha.sunken, mocha.ok, 0.125))
    assert.equal(mocha.diffDel, mixOklab(mocha.sunken, mocha.danger, 0.115))
    assert.equal(mocha.accentFg, '#111111')

    // Light classic theme OKLab ratios
    const latte = derivePaletteTokens({
      appearance: 'light',
      bg: '#eff1f5',
      bgElevated: '#e6e9ef',
      fg: '#4c4f69',
      accent: '#7235d9',
    })
    assert.equal(latte.raised, mixOklab('#eff1f5', '#ffffff', 0.72))
    assert.equal(latte.sunken, mixOklab('#eff1f5', '#4c4f69', 0.03))
    assert.equal(latte.hover, mixOklab('#e6e9ef', '#4c4f69', 0.05))
    assert.equal(latte.active, mixOklab('#e6e9ef', '#4c4f69', 0.085))
    assert.equal(latte.line, mixOklab('#eff1f5', '#4c4f69', 0.105))
    assert.equal(latte.line2, mixOklab('#eff1f5', '#4c4f69', 0.18))
    assert.equal(latte.accentSoft, mixOklab('#eff1f5', '#7235d9', 0.1))
    assert.equal(latte.accentFg, '#ffffff')
  })

  it('adapts all 5 quick accents to OKLCH L=0.76 on dark bases while passing WCAG across all 10 themes', () => {
    assert.equal(QUICK_ACCENT_PRESETS.length, 5)
    for (const preset of QUICK_ACCENT_PRESETS) {
      for (const theme of BUILTIN_THEMES) {
        const resolved = resolveQuickAccent(preset.lightHex, theme.appearance, theme.bg)
        const fg = pickAccentFg(resolved)
        const accentBg = contrastRatio(resolved, theme.bg)
        const fgAccent = contrastRatio(fg, resolved)
        assert.ok(accentBg >= 3.0, `${preset.id} on ${theme.id} accent/bg ${accentBg.toFixed(2)} < 3.0`)
        assert.ok(fgAccent >= 4.5, `${preset.id} on ${theme.id} accentFg/accent ${fgAccent.toFixed(2)} < 4.5`)
        if (theme.appearance === 'dark') {
          const lch = hexToOklch(resolved)
          assert.ok(lch.L >= 0.74 && lch.L <= 0.8, `dark ${preset.id} OKLCH L=${lch.L.toFixed(3)} expected ~0.76`)
        }
      }
    }
    assert.equal(wcagGrade(4.6, 3), 'AAA')
    assert.equal(wcagGrade(3.2, 3), 'AA')
    assert.equal(wcagGrade(2.5, 3), 'LOW')
    assert.equal(wcagGrade(7.1), 'AAA')
    assert.equal(wcagGrade(4.6), 'AA')
    assert.equal(wcagGrade(4.2), 'LOW')
  })

  it('enforces VDI zero-blur guardrails, 760px unified reading axis, Trajectory calibration, bubble, composer, code & diff CSS', () => {
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-slot="conversation.input.model"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-slot="conversation.input.permission"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-composer-card]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('overflow: visible'))
    // Only the macOS duplicate brand mark/name inside .hHd-Xa_logoRow may use display: none —
    // the .hHd-Xa_logoRow container (holding the sidebar toggle) and native DSH Composer controls are never hidden
    const cssWithoutComments = MINIMAL_SHELL_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
    const displayNoneMatches = [...cssWithoutComments.matchAll(/([^{}]+)\{([^{}]*display\s*:\s*none[^{}]*)\}/g)]
    assert.equal(displayNoneMatches.length, 1, 'Only macOS .hHd-Xa_logoRow .hHd-Xa_brand may use display: none in MINIMAL_SHELL_CSS')
    assert.equal(
      displayNoneMatches[0][1].trim(),
      'html[data-sora-mac-titlebar="true"] .hHd-Xa_logoRow .hHd-Xa_brand',
      'Unexpected display: none target in MINIMAL_SHELL_CSS',
    )
    // Header blank border cleanup & platform-gated frameless titlebar rules (zero data-platform dependency)
    assert.ok(!cssWithoutComments.includes('data-platform'), 'MINIMAL_SHELL_CSS must not depend on Electron data-platform')
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme] header[data-window-drag]:not([class*="headerBlank"])'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme][data-sora-win-titlebar="true"] header.wSkVaW_header:not(.wSkVaW_headerBlank):has(.wSkVaW_tabs)'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme][data-sora-mac-titlebar="true"] header.wSkVaW_header:not(.wSkVaW_headerBlank):has(.wSkVaW_tabs)'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-win-titlebar="true"] .hHd-Xa_root:not(.hHd-Xa_collapsed) .hHd-Xa_logoRow'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-win-titlebar="true"] .pI_x6G_frame[data-rightbar-collapsed] header[data-window-drag]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-win-titlebar="true"] [data-dockkit-strip]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-mac-titlebar="true"] [data-dockkit-strip]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('height: 38px;'))
    assert.ok(MINIMAL_SHELL_CSS.includes('data-dsh-dock-fallback-inline="true"'))
    assert.ok(MINIMAL_SHELL_CSS.includes('align-content: start;'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-win-titlebar="true"] header.wSkVaW_headerBlank'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-mac-titlebar="true"] .hHd-Xa_root:not(.hHd-Xa_collapsed) .hHd-Xa_logoRow'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-mac-titlebar="true"]:not([data-fullscreen]) .hHd-Xa_root.hHd-Xa_collapsed'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-mac-titlebar="true"] .pI_x6G_leadingSeat'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-sora-mac-titlebar="true"]:not([data-dsh-bg="custom"]) .hHd-Xa_root'))
    // Old 740px / +28px overrides removed
    assert.ok(!MINIMAL_SHELL_CSS.includes('740px'))
    assert.ok(!MINIMAL_SHELL_CSS.includes('+ 28px'))
    // 760px unified axis scoped to chat (excluding embeddedBody) + 28px padding + scrollbar-gutter + Trajectory calibration
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"])'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-chat-content-width: 760px !important'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-composer-card-max-width: 760px !important'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-composer-side-clearance: 28px'))
    assert.ok(MINIMAL_SHELL_CSS.includes('scrollbar-gutter: stable both-edges'))
    assert.ok(
      MINIMAL_SHELL_CSS.includes(
        '[data-conversation-scroll]:not([class*="embeddedBody"]):not([class*="embeddedBody"] *):has([data-conversation-composer-overlay]) > [data-composer-seat]',
      ),
    )
    // VDI guardrails & data-motion="off"
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsw-mask-blur: none'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsw-menu-backdrop-filter: none'))
    assert.ok(MINIMAL_SHELL_CSS.includes('backdrop-filter: none !important'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-motion="off"]'))
    // User bubble exact selector & directional radius (Option B: 12px 12px 4px 12px, borderless)
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-chat-flow-kind="user"] [data-message-bubble]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('border-radius: 12px 12px 4px 12px'))
    assert.ok(!MINIMAL_SHELL_CSS.includes('[data-chat-flow-kind="user"] > div'))
    // Composer 12px radius, --line-2 border, --raised bg, restrained neutral focus border (Option B)
    assert.ok(MINIMAL_SHELL_CSS.includes('border-color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary))'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-radius-lg: 12px'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-dur-fast: 0ms'))
    // Code block <= 32px header, >= 32px borderless line-number gutter, tab-size: 4, DiffBlock +/- column
    assert.ok(MINIMAL_SHELL_CSS.includes('max-height: 32px'))
    assert.ok(MINIMAL_SHELL_CSS.includes('max(32px,'))
    assert.ok(MINIMAL_SHELL_CSS.includes('tab-size: 4'))
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-diff]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('var(--diff-add'))
    assert.ok(MINIMAL_SHELL_CSS.includes('var(--diff-del'))

    const allCss = renderAllBuiltinThemesCss()
    assert.ok(allCss.includes('--dsh-side-hair:'))
    assert.ok(allCss.includes('--dsh-seg-track:'))
    assert.ok(allCss.includes('--dsh-seg-thumb:'))
    assert.ok(allCss.includes('rgba(24, 24, 20, 0.28)'))
    assert.ok(allCss.includes('rgba(0, 0, 0, 0.55)'))
    assert.ok(allCss.length < 95_000, `All 10 themes + minimal shell CSS unexpectedly large: ${allCss.length}`)
  })

  it('disables global chrome text selection with valid CSS selectors, content whitelist, and inner button protection', () => {
    // Reject illegal wildcard attribute values like [data-slot="sidebar.brand.*"]
    assert.doesNotMatch(
      MINIMAL_SHELL_CSS,
      /\[data-slot="[^"]*\*"\]/,
      'CSS attribute selectors must use valid ^= prefix syntax instead of literal * wildcards',
    )

    // Verify balanced CSS braces after stripping comments
    const stripped = MINIMAL_SHELL_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
    let depth = 0
    for (const ch of stripped) {
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        assert.ok(depth >= 0, 'Unbalanced closing brace in MINIMAL_SHELL_CSS')
      }
    }
    assert.equal(depth, 0, 'Unbalanced opening brace in MINIMAL_SHELL_CSS')

    // Parse top-level selector -> declaration blocks (outside @media)
    const withoutAtRules = stripped.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
    const rules = []
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g
    let match
    while ((match = ruleRe.exec(withoutAtRules)) !== null) {
      const selectors = match[1]
        .split(',')
        .map((s) => s.trim().replace(/\s+/g, ' '))
        .filter(Boolean)
      const body = match[2]
      rules.push({ selectors, body })
    }

    const hasNone = (body) => /user-select:\s*none\b/.test(body) && /-webkit-user-select:\s*none\b/.test(body)
    const hasText = (body) => /user-select:\s*text\b/.test(body) && /-webkit-user-select:\s*text\b/.test(body)

    const globalNoneSelectors = [
      'html[data-dsh-theme]',
      'html[data-dsh-theme] body',
      'html[data-dsh-theme] button',
      'html[data-dsh-theme] [role="button"]',
      'html[data-dsh-theme] [role="tab"]',
      'html[data-dsh-theme] [role="menuitem"]',
      'html[data-dsh-theme] [role="menuitemradio"]',
      'html[data-dsh-theme] header[data-window-drag]',
      'html[data-dsh-theme] [data-composer-dock]',
      'html[data-dsh-theme] [data-slot="sidebar.brand"]',
      'html[data-dsh-theme] [data-slot^="sidebar.brand."]',
      'html[data-dsh-theme] [data-slot="conversation.hero.brand.mark"]',
      'html[data-dsh-theme] [data-slot^="conversation.input."]',
    ]
    const chromeRules = rules.filter(
      (r) => r.selectors.includes('html[data-dsh-theme] body') && hasNone(r.body),
    )
    assert.equal(chromeRules.length, 1, 'Expected exactly one deduplicated global chrome non-selectable rule block')
    const chromeIdx = rules.indexOf(chromeRules[0])
    for (const sel of globalNoneSelectors) {
      assert.ok(
        rules[chromeIdx].selectors.includes(sel),
        `Missing global non-selectable chrome selector: ${sel}`,
      )
    }

    const whitelistTextSelectors = [
      'html[data-dsh-theme] input',
      'html[data-dsh-theme] textarea',
      'html[data-dsh-theme] [contenteditable="true"]',
      'html[data-dsh-theme] [contenteditable=""]',
      'html[data-dsh-theme] [role="textbox"]',
      'html[data-dsh-theme] [data-chat-flow]',
      'html[data-dsh-theme] [data-chat-flow-kind]',
      'html[data-dsh-theme] [data-text-interaction-surface]',
      'html[data-dsh-theme] pre',
      'html[data-dsh-theme] code',
      'html[data-dsh-theme] .md-code-block',
      'html[data-dsh-theme] .md-code-block pre.shiki',
      'html[data-dsh-theme] .dsh-artifact__source',
      'html[data-dsh-theme] .dsh-artifact__stage',
      'html[data-dsh-theme] .dsh-artifact__emptyexample',
      'html[data-dsh-theme] .dsh-artifact__emptyroot',
      'html[data-dsh-theme] .xterm',
      'html[data-dsh-theme] .xterm-screen',
      'html[data-dsh-theme] .xterm-rows',
      'html[data-dsh-theme] .cm-content',
      'html[data-dsh-theme] .cm-line',
      'html[data-dsh-theme] [data-shortcut-modal="settings"] [role="alert"]',
      'html[data-dsh-theme] [data-shortcut-modal="settings"] code',
      'html[data-dsh-theme] [data-shortcut-modal="settings"] pre',
      'html[data-dsh-theme] .dsh-sora-about__meta-val',
      'html[data-dsh-theme] [data-copy-version]',
      'html[data-dsh-theme] [data-selectable="true"]',
    ]
    const whitelistIdx = rules.findIndex(
      (r) => r.selectors.includes('html[data-dsh-theme] [data-chat-flow]') && hasText(r.body),
    )
    assert.ok(whitelistIdx > chromeIdx, 'Whitelist rule must follow global chrome disable rule')
    for (const sel of whitelistTextSelectors) {
      assert.ok(
        rules[whitelistIdx].selectors.includes(sel),
        `Missing selection whitelist selector: ${sel}`,
      )
    }

    const innerButtonProtectionSelectors = [
      'html[data-dsh-theme] [data-chat-flow] button',
      'html[data-dsh-theme] [data-chat-flow] [role="button"]',
      'html[data-dsh-theme] [data-chat-flow-kind] button',
      'html[data-dsh-theme] [data-chat-flow-kind] [role="button"]',
      'html[data-dsh-theme] [data-text-interaction-surface] button',
      'html[data-dsh-theme] [data-text-interaction-surface] [role="button"]',
      'html[data-dsh-theme] .md-code-block button',
      'html[data-dsh-theme] .md-code-block [role="button"]',
    ]
    for (const sel of innerButtonProtectionSelectors) {
      const idx = rules.findIndex((r) => r.selectors.includes(sel) && hasNone(r.body))
      assert.ok(idx > whitelistIdx, `Inner button protection ${sel} must follow whitelist rule`)
    }
  })
})

describe('legacy removed image-skin fallback migration', () => {
  it('migrates all 5 removed third-party image skins by original polarity', () => {
    assert.equal(Object.keys(REMOVED_LEGACY_IMAGE_SKINS).length, 5)

    const blue = resolveMigratedThemeId('blue-fantasy')
    assert.equal(blue.themeId, 'light-default')
    assert.equal(blue.migratedFromRemovedSkin, true)

    for (const darkId of ['whale-song', 'blueprint', 'crt-phosphor', 'maid-atelier']) {
      const migrated = resolveMigratedThemeId(darkId)
      assert.equal(migrated.themeId, 'dark-default', `${darkId} should migrate to dark-default`)
      assert.equal(migrated.migratedFromRemovedSkin, true)
    }

    // Legacy v1 localStorage skin selection triggers migration & records one-time notice
    const storeMap = new Map([
      [
        LEGACY_STORAGE_KEY_V1,
        JSON.stringify({ kind: 'skin', id: 'maid-atelier', appearance: 'dark' }),
      ],
    ])
    const mockStorage = {
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => storeMap.set(k, v),
    }
    const migrated = readStoredAppearance(mockStorage)
    assert.equal(migrated.activeThemeId, 'dark-default')
    assert.deepEqual(migrated.migrationNotice, { fromId: 'maid-atelier', toId: 'dark-default' })
    assert.ok(storeMap.has(STORAGE_KEY_V2), 'v2 storage written during migration')
  })
})

describe('local JSON-only $DSH_HOME/skins/ scanner', () => {
  it('loads valid JSON color extensions and skips malformed/invalid-hex/symlink files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-json-'))
    try {
      await writeFile(
        join(dir, 'forest.json'),
        JSON.stringify({
          name: 'Forest Night',
          appearance: 'dark',
          bg: '#101914',
          bgElevated: '#16231c',
          fg: '#e8f3ec',
          accent: '#4ade80',
        }),
      )
      await writeFile(
        join(dir, 'bad-hex.json'),
        JSON.stringify({
          name: 'Broken Hex',
          bg: 'rgb(0,0,0)',
          bgElevated: '#111111',
          fg: '#ffffff',
          accent: '#3b82f6',
        }),
      )
      await writeFile(join(dir, 'syntax-err.json'), '{ not valid json')
      await writeFile(join(dir, 'ignored.webp'), 'binary-not-loaded')
      await symlink(join(dir, 'forest.json'), join(dir, 'link.json'))

      const result = await scanLocalJsonThemes(dir)
      assert.equal(result.themes.length, 1)
      assert.equal(result.themes[0].id, 'local-forest')
      assert.equal(result.themes[0].name, 'Forest Night')
      assert.ok(result.themes[0].tokens.fgMuted.startsWith('#'))

      const skippedNames = result.skippedFiles.map((f) => f.fileName).sort()
      assert.deepEqual(skippedNames, ['bad-hex.json', 'link.json', 'syntax-err.json'])
      assert.equal(result.truncated, false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('caps candidate JSON scanning and skippedFiles with truncated=true when directory exceeds limits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-cap-'))
    try {
      const totalInvalid = MAX_LOCAL_SKIN_CANDIDATES + 12
      for (let i = 0; i < totalInvalid; i += 1) {
        const idx = String(i).padStart(3, '0')
        await writeFile(join(dir, `invalid-${idx}.json`), '{broken-json', 'utf8')
      }

      const result = await scanLocalJsonThemes(dir)
      assert.equal(result.themes.length, 0)
      assert.equal(result.scannedCandidates, MAX_LOCAL_SKIN_CANDIDATES)
      assert.ok(result.skippedFiles.length <= MAX_SKIPPED_FILES)
      assert.equal(result.skippedFiles.length, MAX_SKIPPED_FILES)
      assert.equal(result.truncated, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('blocks outside symlinks via O_NOFOLLOW, rejects oversized sparse files pre-read, and aborts read-phase growth', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-sec-'))
    const skinsDir = join(parent, 'skins')
    const outsideFile = join(parent, 'outside.json')
    try {
      const { mkdir, realpath } = await import('node:fs/promises')
      await mkdir(skinsDir, { recursive: true })
      await writeFile(
        outsideFile,
        JSON.stringify({
          name: 'Outside Theme',
          appearance: 'dark',
          bg: '#101010',
          bgElevated: '#1a1a1a',
          fg: '#f0f0f0',
          accent: '#60a5fa',
        }),
        'utf8',
      )

      // 1. Symlink pointing outside skinsDir -> rejected atomically
      const escapeLink = join(skinsDir, 'escape.json')
      await symlink(outsideFile, escapeLink)
      const realSkins = await realpath(skinsDir)
      await assert.rejects(
        () => readBoundedSkinFile(escapeLink, MAX_LOCAL_JSON_SKIN_BYTES, realSkins),
        /Symbolic links are not permitted|escapes skins directory/,
      )

      // 2. Oversized sparse file -> rejected at handle.stat() pre-read check with zero content read
      const sparsePath = join(skinsDir, 'sparse-huge.json')
      const fh = await open(sparsePath, 'w')
      try {
        await fh.truncate(MAX_LOCAL_JSON_SKIN_BYTES + 1024 * 1024)
      } finally {
        await fh.close()
      }
      await assert.rejects(
        () => readBoundedSkinFile(sparsePath, MAX_LOCAL_JSON_SKIN_BYTES, realSkins),
        /exceeds .* bytes limit/,
      )

      const scanned = await scanLocalJsonThemes(skinsDir)
      assert.equal(scanned.themes.length, 0)
      assert.deepEqual(
        scanned.skippedFiles.map((f) => f.fileName).sort(),
        ['escape.json', 'sparse-huge.json'],
      )

      // 3. Read-phase growth beyond maxBytes -> aborts immediately without further reads
      let readCalls = 0
      const growingHandle = {
        async stat() {
          return { isFile: () => true, size: 32 }
        },
        async read(buffer, offset, length) {
          readCalls += 1
          const chunkLen = Math.min(40, length)
          buffer.fill(0x61, offset, offset + chunkLen)
          return { bytesRead: chunkLen }
        },
      }
      await assert.rejects(
        () => readBoundedHandle(growingHandle, 64),
        /File exceeds 64 bytes limit/,
      )
      assert.equal(readCalls, 2, 'read loop must abort immediately once cumulative bytes exceed maxBytes')
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  })

  it('rejects handle/path identity mismatch and post-open symlink swap on platforms without O_NOFOLLOW with 0 reads and handle closed', async () => {
    const fakeRoot = '/virtual/dsh/skins'
    const fakeFile = `${fakeRoot}/theme.json`
    const makeBigIntStat = ({ isFile = true, isSymlink = false, size = 32n, dev = 7n, ino = 1001n } = {}) => ({
      isFile: () => isFile,
      isSymbolicLink: () => isSymlink,
      size,
      dev,
      ino,
    })

    // Case 1: ino mismatch between opened handle and postLst (TOCTOU file replacement)
    {
      let lstatCount = 0
      let readCalls = 0
      let closed = false
      let sawBigIntFhStat = false
      let sawBigIntLstat = false

      await assert.rejects(
        () =>
          readBoundedSkinFile(fakeFile, MAX_LOCAL_JSON_SKIN_BYTES, fakeRoot, {
            noFollowFlag: 0,
            realpath: async (p) => p,
            lstat: async (_p, opts) => {
              lstatCount += 1
              if (opts?.bigint === true) sawBigIntLstat = true
              return makeBigIntStat({ dev: 7n, ino: lstatCount === 1 ? 1001n : 2002n })
            },
            open: async () => ({
              async stat(opts) {
                if (opts?.bigint === true) sawBigIntFhStat = true
                return makeBigIntStat({ dev: 7n, ino: 1001n })
              },
              async read() {
                readCalls += 1
                return { bytesRead: 0 }
              },
              async close() {
                closed = true
              },
            }),
          }),
        /File identity changed during open/,
      )
      assert.equal(sawBigIntFhStat, true, 'fh.stat must request bigint stats')
      assert.equal(sawBigIntLstat, true, 'lstat must request bigint stats')
      assert.equal(readCalls, 0, 'must perform 0 reads when handle/path ino differs')
      assert.equal(closed, true, 'must close handle in finally on ino mismatch')
    }

    // Case 2: dev mismatch between opened handle and postLst
    {
      let readCalls = 0
      let closed = false

      await assert.rejects(
        () =>
          readBoundedSkinFile(fakeFile, MAX_LOCAL_JSON_SKIN_BYTES, fakeRoot, {
            noFollowFlag: 0,
            realpath: async (p) => p,
            lstat: async () => makeBigIntStat({ dev: 9n, ino: 1001n }),
            open: async () => ({
              async stat() {
                return makeBigIntStat({ dev: 7n, ino: 1001n })
              },
              async read() {
                readCalls += 1
                return { bytesRead: 0 }
              },
              async close() {
                closed = true
              },
            }),
          }),
        /File identity changed during open/,
      )
      assert.equal(readCalls, 0, 'must perform 0 reads when handle/path dev differs')
      assert.equal(closed, true, 'must close handle in finally on dev mismatch')
    }

    // Case 3: postLst becomes a symlink between pre-check and post-open verification
    {
      let lstatCount = 0
      let readCalls = 0
      let closed = false

      await assert.rejects(
        () =>
          readBoundedSkinFile(fakeFile, MAX_LOCAL_JSON_SKIN_BYTES, fakeRoot, {
            noFollowFlag: 0,
            realpath: async (p) => p,
            lstat: async () => {
              lstatCount += 1
              return lstatCount === 1
                ? makeBigIntStat({ isFile: true, isSymlink: false, dev: 7n, ino: 1001n })
                : makeBigIntStat({ isFile: false, isSymlink: true, dev: 7n, ino: 1001n })
            },
            open: async () => ({
              async stat() {
                return makeBigIntStat({ isFile: true, dev: 7n, ino: 1001n })
              },
              async read() {
                readCalls += 1
                return { bytesRead: 0 }
              },
              async close() {
                closed = true
              },
            }),
          }),
        /Symbolic links are not permitted/,
      )
      assert.equal(readCalls, 0, 'must perform 0 reads when postLst is a symlink')
      assert.equal(closed, true, 'must close handle in finally when postLst is a symlink')
    }

    // Case 4: oversized fhStat.size on no-O_NOFOLLOW path rejects pre-read with 0 reads & handle closed
    {
      let readCalls = 0
      let closed = false

      await assert.rejects(
        () =>
          readBoundedSkinFile(fakeFile, 64, fakeRoot, {
            noFollowFlag: 0,
            realpath: async (p) => p,
            lstat: async () => makeBigIntStat({ size: 65n, dev: 7n, ino: 1001n }),
            open: async () => ({
              async stat() {
                return makeBigIntStat({ size: 65n, dev: 7n, ino: 1001n })
              },
              async read() {
                readCalls += 1
                return { bytesRead: 0 }
              },
              async close() {
                closed = true
              },
            }),
          }),
        /File exceeds 64 bytes limit/,
      )
      assert.equal(readCalls, 0, 'must perform 0 reads when fhStat.size exceeds maxBytes')
      assert.equal(closed, true, 'must close handle in finally when fhStat.size exceeds maxBytes')
    }
  })
})

describe('Host routes single-arg Node HTTP contract, fail-closed owner admission & atomic state persistence', () => {
  it('enforces 503/401/403 on both catalog & state routes and persists custom palette atomically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-host-'))
    let server = null
    try {
      const routes = new Map()
      let currentConn = undefined
      const mockCtx = {
        reflect: {
          get(svc) {
            if (svc === 'webServer') {
              return {
                register(route) {
                  assert.equal(arguments.length, 1, 'webServer.register must be called with a single route object')
                  assert.equal(route.kind, 'exact')
                  assert.equal(typeof route.handler, 'function')
                  routes.set(route.path, route.handler)
                  return () => {}
                },
              }
            }
            if (svc === 'connection') return currentConn
            return undefined
          },
        },
        inject(_deps, cb) {
          cb(mockCtx)
        },
      }

      applyHost(mockCtx, { dshHome: dir })
      assert.equal(routes.has(API_CATALOG_PATH), true)
      assert.equal(routes.has(API_STATE_PATH), true)
      assert.equal(routes.has(API_BACKGROUND_PATH), true)
      assert.equal(routes.has(API_BACKGROUND_CURRENT_PATH), true)
      assert.equal(routes.size, 4, 'Expected exactly 4 offline-skins routes (no legacy /assets route)')

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end('not found')
      })
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const { port } = server.address()

      const invoke = async (path, method = 'GET', body, rawBody = undefined) => {
        const url = `http://127.0.0.1:${port}${path}`
        return fetch(url, {
          method,
          headers: (body !== undefined || rawBody !== undefined)
            ? { 'content-type': 'application/json' }
            : undefined,
          body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined),
        })
      }

      // Fail-closed checks: missing connection -> 503
      currentConn = undefined
      assert.equal((await invoke(API_CATALOG_PATH)).status, 503)
      assert.equal((await invoke(API_STATE_PATH)).status, 503)

      // Missing admit() -> 503
      currentConn = {}
      assert.equal((await invoke(API_CATALOG_PATH)).status, 503)
      assert.equal((await invoke(API_STATE_PATH)).status, 503)

      // admit() throws -> 503
      currentConn = {
        admit() {
          throw new Error('auth service error')
        },
      }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 503)
      assert.equal((await invoke(API_STATE_PATH)).status, 503)

      // Numeric rejection 401 & 403
      currentConn = { admit: () => ({ rejection: 401 }) }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 401)
      assert.equal((await invoke(API_STATE_PATH)).status, 401)

      currentConn = { admit: () => ({ rejection: 403 }) }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 403)
      assert.equal((await invoke(API_STATE_PATH)).status, 403)

      // Non-owner principal -> 403
      currentConn = { admit: () => ({ peer: { principal: { kind: 'guest' } } }) }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 403)
      assert.equal((await invoke(API_STATE_PATH)).status, 403)

      // Owner allowed (assert IncomingMessage received)
      let sawIncomingMessage = false
      currentConn = {
        admit(req) {
          sawIncomingMessage = req instanceof http.IncomingMessage
          return { peer: { principal: { kind: 'owner' } } }
        },
      }
      const catRes = await invoke(API_CATALOG_PATH)
      assert.equal(catRes.status, 200)
      assert.equal(sawIncomingMessage, true, 'conn.admit must receive Node IncomingMessage')
      const cat = await catRes.json()
      assert.equal(cat.themes.length, 10)
      assert.equal(cat.defaultTheme, 'dark-default')

      // HEAD works on both routes
      assert.equal((await invoke(API_CATALOG_PATH, 'HEAD')).status, 200)
      assert.equal((await invoke(API_STATE_PATH, 'HEAD')).status, 200)

      // PUT custom palette
      const customPalette = {
        appearance: 'dark',
        bg: '#101218',
        bgElevated: '#171a23',
        fg: '#eff2f7',
        accent: '#60a5fa',
      }
      const putRes = await invoke(API_STATE_PATH, 'PUT', {
        activeThemeId: CUSTOM_THEME_ID,
        customPalette,
      })
      assert.equal(putRes.status, 200)

      if (process.platform !== 'win32') {
        const st = await stat(join(dir, STATE_FILENAME))
        assert.equal(st.mode & 0o777, 0o600)
      }

      // Malformed JSON -> 400
      assert.equal((await invoke(API_STATE_PATH, 'PUT', undefined, '{bad-json')).status, 400)

      // Invalid PUT rejected with 400
      assert.equal((await invoke(API_STATE_PATH, 'PUT', { activeThemeId: 'custom' })).status, 400)
      assert.equal((await invoke(API_STATE_PATH, 'PUT', { activeThemeId: 'maid-atelier' })).status, 400)

      // Oversized body (> 64 KiB) -> 413 + Connection: close
      const hugeLen = MAX_STATE_BODY_BYTES + 1024
      const oversizedRes = await new Promise((resolveReq, rejectReq) => {
        let socketClosed = false
        const r = http.request(
          {
            host: '127.0.0.1',
            port,
            path: API_STATE_PATH,
            method: 'PUT',
            headers: {
              'content-type': 'application/json',
              'content-length': String(hugeLen),
            },
          },
          (resp) => {
            resp.socket?.once('close', () => {
              socketClosed = true
            })
            let raw = ''
            resp.on('data', (c) => {
              raw += c
            })
            resp.on('end', () => {
              setTimeout(() => {
                resolveReq({
                  status: resp.statusCode,
                  connection: resp.headers.connection,
                  body: raw,
                  socketClosed,
                })
              }, 20)
            })
          },
        )
        r.on('error', (err) => {
          if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') rejectReq(err)
        })
        r.flushHeaders()
      })
      assert.equal(oversizedRes.status, 413)
      assert.equal(oversizedRes.connection, 'close')
      assert.equal(oversizedRes.socketClosed, true)

      // Unsupported method -> 405
      assert.equal((await invoke(API_CATALOG_PATH, 'POST')).status, 405)
      assert.equal((await invoke(API_STATE_PATH, 'DELETE')).status, 405)

      // GET reads persisted state back
      const getRes = await invoke(API_STATE_PATH)
      assert.equal(getRes.status, 200)
      const saved = await getRes.json()
      assert.equal(saved.activeThemeId, CUSTOM_THEME_ID)
      assert.deepEqual(saved.customPalette, customPalette)
    } finally {
      if (server) {
        await new Promise((r) => server.close(r))
      }
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('hard-stops streaming oversized PUT body with 413+close and enforces 408 timeout on stalled bodies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-http-limits-'))
    let server = null
    try {
      const routes = new Map()
      const mockCtx = {
        webServer: {
          register(route) {
            routes.set(route.path, route.handler)
            return () => {}
          },
        },
        connection: {
          admit: () => ({ peer: { principal: { kind: 'owner' } } }),
        },
      }
      applyHost(mockCtx, { dshHome: dir, bodyReadTimeoutMs: 250 })

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end('not found')
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address()

      // 1. Streaming overflow (chunked, no Content-Length) -> 413 + Connection: close, stops reading immediately
      const streamRes = await new Promise((resolveReq, rejectReq) => {
        let chunksSent = 0
        let settled = false
        let interval = null
        const r = http.request(
          {
            host: '127.0.0.1',
            port,
            path: API_STATE_PATH,
            method: 'PUT',
            headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
          },
          (resp) => {
            if (interval) clearInterval(interval)
            let raw = ''
            resp.on('data', (c) => {
              raw += c
            })
            resp.on('end', () => {
              if (!settled) {
                settled = true
                resolveReq({ status: resp.statusCode, connection: resp.headers.connection, body: raw, chunksSent })
              }
            })
          },
        )
        r.on('error', (err) => {
          if (interval) clearInterval(interval)
          if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET' && !settled) {
            settled = true
            rejectReq(err)
          }
        })
        const chunk = Buffer.alloc(16 * 1024, 0x78)
        interval = setInterval(() => {
          if (r.destroyed || settled) {
            clearInterval(interval)
            return
          }
          chunksSent += 1
          r.write(chunk)
          if (chunksSent >= 20) clearInterval(interval)
        }, 5)
      })
      assert.equal(streamRes.status, 413)
      assert.equal(streamRes.connection, 'close')
      assert.ok(streamRes.chunksSent < 10, `expected early abort, sent ${streamRes.chunksSent} chunks`)

      // Verify readBoundedJsonBody detaches listeners immediately on overflow
      const fakeReq = new Readable({ read() {} })
      fakeReq.headers = {}
      const bodyPromise = readBoundedJsonBody(fakeReq, 32, 500)
      fakeReq.push(Buffer.alloc(20, 0x61))
      fakeReq.push(Buffer.alloc(20, 0x62))
      const boundedRes = await bodyPromise
      assert.equal(boundedRes.ok, false)
      assert.equal(boundedRes.status, 413)
      assert.equal(fakeReq.listenerCount('data'), 0)
      assert.equal(fakeReq.listenerCount('end'), 0)

      // 2. Slow/stalled request body -> 408 Request Timeout + Connection: close
      const timeoutRes = await new Promise((resolveReq, rejectReq) => {
        let socketClosed = false
        const r = http.request(
          {
            host: '127.0.0.1',
            port,
            path: API_STATE_PATH,
            method: 'PUT',
            headers: {
              'content-type': 'application/json',
              'content-length': '64',
            },
          },
          (resp) => {
            resp.socket?.once('close', () => {
              socketClosed = true
            })
            let raw = ''
            resp.on('data', (c) => {
              raw += c
            })
            resp.on('end', () => {
              setTimeout(() => {
                resolveReq({
                  status: resp.statusCode,
                  connection: resp.headers.connection,
                  body: raw,
                  socketClosed,
                })
              }, 20)
            })
          },
        )
        r.on('error', (err) => {
          if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') rejectReq(err)
        })
        r.write('{"activeThemeId":')
        // Intentionally stall and never send remaining bytes
      })
      assert.equal(timeoutRes.status, 408)
      assert.equal(timeoutRes.connection, 'close')
      assert.equal(timeoutRes.socketClosed, true)
    } finally {
      if (server) {
        await new Promise((r) => server.close(r))
      }
      await rm(dir, { recursive: true, force: true })
    }
  })
})

test('client plugin withdraws from sidebar, registers settings.section + settings.section.icon, and syncs DOM/theme-color', () => {
  const registered = []
  applyClient({
    slots: {
      inject(_name, fn) {
        fn()
      },
      register(spec, comp) {
        registered.push({ spec, comp })
      },
    },
    locale: {
      register() {},
    },
  })

  const names = registered.map((r) => r.spec.name)
  assert.deepEqual(names, ['settings.section', 'settings.section.icon', 'settings.general.item', 'settings.general.item'])
  assert.ok(!names.includes('sidebar.footer.action'), 'Must not register in left sidebar')
  assert.equal(registered[0].spec.id, SETTINGS_SECTION_ID)
  assert.equal(registered[0].spec.order, 220)
  assert.equal(registered[1].spec.id, SETTINGS_SECTION_ID)
  assert.equal(registered[2].spec.id, CONTEXT_METER_SETTING_ID)
  assert.equal(registered[2].spec.order, CONTEXT_METER_SETTING_ORDER)
  assert.equal(CONTEXT_METER_SETTING_ORDER, 25)
  assert.equal(registered[3].spec.id, MOTION_SETTING_ID)
  assert.equal(registered[3].spec.order, MOTION_SETTING_ORDER)
  assert.equal(MOTION_SETTING_ORDER, 26)

  // DOM theme + theme-color sync
  const doc = createMockDocument()
  applyBuiltinTheme(doc, 'oled')
  assert.equal(doc.documentElement.getAttribute('data-dsh-theme'), 'oled')
  assert.equal(doc.body.hasAttribute('data-ds-dark-theme'), true)
  assert.equal(doc.querySelector('meta[name="theme-color"]').getAttribute('content'), '#0c0c0e')

  applyCustomPalette(doc, {
    appearance: 'light',
    bg: '#ffffff',
    bgElevated: '#f4f4f6',
    fg: '#18181b',
    accent: '#2563eb',
  })
  assert.equal(doc.documentElement.getAttribute('data-dsh-theme'), CUSTOM_THEME_ID)
  assert.equal(doc.body.hasAttribute('data-ds-dark-theme'), false)
  assert.equal(doc.querySelector('meta[name="theme-color"]').getAttribute('content'), '#f4f4f6')

  // Bilingual key alignment & simplified panel title (subtitle removed)
  assert.deepEqual(
    Object.keys(OFFLINE_SKINS_MESSAGES.zh).sort(),
    Object.keys(OFFLINE_SKINS_MESSAGES.en).sort(),
  )
  assert.equal(OFFLINE_SKINS_MESSAGES.zh['panel.title'], '外观')
  assert.equal(OFFLINE_SKINS_MESSAGES.en['panel.title'], 'Appearance')
  assert.equal('panel.subtitle' in OFFLINE_SKINS_MESSAGES.zh, false)
  assert.equal('panel.subtitle' in OFFLINE_SKINS_MESSAGES.en, false)

  // Brand name reading for mini preview card
  const prevBrand = globalThis.__DSH_SORA_BRAND__
  try {
    delete globalThis.__DSH_SORA_BRAND__
    assert.equal(readActiveBrandName(), 'DSH Sora')
    globalThis.__DSH_SORA_BRAND__ = { name: 'Custom Studio' }
    assert.equal(readActiveBrandName(), 'Custom Studio')
  } finally {
    if (prevBrand === undefined) delete globalThis.__DSH_SORA_BRAND__
    else globalThis.__DSH_SORA_BRAND__ = prevBrand
  }

  // Custom background DOM application: VDI zero-filter default when blurPx === 0
  applyCustomBackgroundToDocument(doc, {
    fileName: 'custom-bg.png',
    mimeType: 'image/png',
    revision: 'abcd1234',
    opacity: 0.2,
    blurPx: 0,
    surfaceOpacity: 0.9,
  })
  assert.equal(doc.documentElement.getAttribute('data-dsh-bg'), 'custom')
  assert.equal(doc.documentElement.getAttribute('data-dsh-bg-blur'), null, 'blurPx=0 must not enable blur layer')
  assert.equal(doc.documentElement.style.getPropertyValue('--dsh-custom-bg-opacity'), '0.2')
  assert.equal(doc.documentElement.style.getPropertyValue('--dsh-bg-surface-alpha'), '0.9')

  applyCustomBackgroundToDocument(doc, {
    fileName: 'custom-bg.png',
    mimeType: 'image/png',
    revision: 'abcd1234',
    opacity: 0.25,
    blurPx: 8,
    surfaceOpacity: 0.85,
  })
  assert.equal(doc.documentElement.getAttribute('data-dsh-bg-blur'), 'on')
  assert.equal(doc.documentElement.style.getPropertyValue('--dsh-custom-bg-blur'), '8px')

  applyCustomBackgroundToDocument(doc, null)
  assert.equal(doc.documentElement.getAttribute('data-dsh-bg'), null)
  assert.equal(doc.documentElement.getAttribute('data-dsh-bg-blur'), null)
  assert.equal(doc.documentElement.style.getPropertyValue('--dsh-custom-bg-image'), '')

  // Guardrail CSS invariants: never put z-index on #root or clip [data-composer-card];
  // custom background override CSS mounts AFTER theme variables and preserves reduced-transparency guardrail.
  const strippedShellCss = MINIMAL_SHELL_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
  const strippedBgCss = CUSTOM_BACKGROUND_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.ok(!strippedShellCss.includes('#root'))
  assert.ok(!strippedBgCss.includes('#root'))
  assert.ok(strippedBgCss.includes('prefers-reduced-transparency: reduce'))
  const headIds = [...doc.head._children].map((n) => n.id).filter(Boolean)
  assert.ok(
    headIds.indexOf(THEME_STYLE_ELEMENT_ID) < headIds.indexOf(CUSTOM_BG_STYLE_ELEMENT_ID),
    'custom background override stylesheet must be appended after theme variables stylesheet',
  )

  // #12 OKLab palette editor slider & derived chip overflow protection
  assert.match(UI_CSS, /\.dsh-os-color-row\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s)
  assert.match(UI_CSS, /\.dsh-os-sliders\s*\{[^}]*flex-direction:\s*column;/s)
  assert.match(UI_CSS, /\.dsh-os-slider-field\s*\{[^}]*grid-template-columns:\s*38px minmax\(0,\s*1fr\);/s)
  assert.match(UI_CSS, /\.dsh-os-slider-field\s*>\s*span\s*\{[^}]*white-space:\s*nowrap;/s)
  assert.match(
    UI_CSS,
    /\.dsh-os-slider-field input\[type="range"\]\s*\{[^}]*min-width:\s*0;[^}]*width:\s*100%;[^}]*max-width:\s*100%;[^}]*box-sizing:\s*border-box;/s,
  )
  assert.match(UI_CSS, /\.dsh-os-derived-grid\s*\{[^}]*repeat\(5,\s*minmax\(0,\s*1fr\)\);/s)
  assert.match(
    UI_CSS,
    /\.dsh-os-derived-label\s*\{[^}]*min-width:\s*0;[^}]*font-size:\s*11px;[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s,
  )
})

test('context meter display mode preference persists, broadcasts live events, syncs storage, and cleans up', () => {
  assert.equal(normalizeContextMeterMode('remaining'), 'remaining')
  assert.equal(normalizeContextMeterMode('used'), 'used')
  assert.equal(normalizeContextMeterMode('bogus'), 'used')
  assert.equal(normalizeContextMeterMode(null), 'used')

  const map = new Map()
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
  }
  const listeners = new Map()
  const dispatched = []
  const fakeWin = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(ev) {
      dispatched.push(ev)
      for (const fn of listeners.get(ev.type) ?? []) fn(ev)
      return true
    },
  }

  assert.equal(readContextMeterMode(storage), 'used')
  const observed = []
  const unsubscribe = subscribeContextMeterMode((mode) => observed.push(mode), fakeWin, storage)

  const written = writeContextMeterMode('remaining', storage, fakeWin)
  assert.equal(written, 'remaining')
  assert.equal(map.get(CONTEXT_METER_STORAGE_KEY), 'remaining')
  assert.equal(readContextMeterMode(storage), 'remaining')
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].type, CONTEXT_METER_EVENT_NAME)
  assert.deepEqual(observed, ['remaining'])

  // Cross-tab storage event updates live
  for (const fn of listeners.get('storage') ?? []) {
    fn({ key: CONTEXT_METER_STORAGE_KEY, newValue: 'used' })
  }
  assert.deepEqual(observed, ['remaining', 'used'])

  // Unrelated storage key is ignored
  for (const fn of listeners.get('storage') ?? []) {
    fn({ key: 'other-key', newValue: 'remaining' })
  }
  assert.deepEqual(observed, ['remaining', 'used'])

  // Cleanup removes both listeners
  unsubscribe()
  assert.equal(listeners.get(CONTEXT_METER_EVENT_NAME)?.size ?? 0, 0)
  assert.equal(listeners.get('storage')?.size ?? 0, 0)

  // Storage throwing errors gracefully falls back to 'used'
  const brokenStorage = {
    getItem() {
      throw new Error('denied')
    },
    setItem() {
      throw new Error('quota')
    },
  }
  assert.equal(readContextMeterMode(brokenStorage), 'used')
  assert.equal(writeContextMeterMode('remaining', brokenStorage, fakeWin), 'remaining')

  // Bilingual General Settings copy exists
  assert.equal(OFFLINE_SKINS_MESSAGES.zh['general.contextMeter.title'], '底栏上下文显示')
  assert.equal(OFFLINE_SKINS_MESSAGES.en['general.contextMeter.title'], 'Context meter display')
  assert.equal(OFFLINE_SKINS_MESSAGES.zh['general.contextMeter.used'], '已用（默认）')
  assert.equal(OFFLINE_SKINS_MESSAGES.en['general.contextMeter.used'], 'Used (default)')
  assert.equal(OFFLINE_SKINS_MESSAGES.zh['general.contextMeter.remaining'], '剩余')
  assert.equal(OFFLINE_SKINS_MESSAGES.en['general.contextMeter.remaining'], 'Remaining')

  // Render settings.general.item component and verify live radio toggle interaction
  const registered = []
  applyClient({
    slots: {
      inject(_name, fn) {
        fn()
      },
      register(spec, comp) {
        registered.push({ spec, comp })
      },
    },
    locale: {
      getSnapshot: () => ({ active: 'zh' }),
      register() {},
    },
  })
  const generalRowEntry = registered.find((r) => r.spec.name === 'settings.general.item')
  assert.ok(generalRowEntry)

  const rowStorageMap = new Map()
  const rowListeners = new Map()
  const rowDispatched = []
  const prevStorage = globalThis.localStorage
  const prevWindow = globalThis.window
  const prevReact = globalThis.__DSH_TEST_REACT__
  let hookState = null
  let hasHookState = false
  const effectCleanups = []

  globalThis.localStorage = {
    getItem: (k) => rowStorageMap.get(k) ?? null,
    setItem: (k, v) => rowStorageMap.set(k, String(v)),
    removeItem: (k) => rowStorageMap.delete(k),
  }
  globalThis.window = {
    addEventListener(type, fn) {
      if (!rowListeners.has(type)) rowListeners.set(type, new Set())
      rowListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      rowListeners.get(type)?.delete(fn)
    },
    dispatchEvent(ev) {
      rowDispatched.push(ev)
      for (const fn of rowListeners.get(ev.type) ?? []) fn(ev)
      return true
    },
  }
  globalThis.__DSH_TEST_REACT__ = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(init) {
      if (!hasHookState) {
        hookState = typeof init === 'function' ? init() : init
        hasHookState = true
      }
      return [
        hookState,
        (next) => {
          hookState = typeof next === 'function' ? next(hookState) : next
        },
      ]
    },
    useEffect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
    },
    useCallback(fn) {
      return fn
    },
  }

  try {
    const firstRender = generalRowEntry.comp()
    assert.equal(firstRender.props['data-context-meter-setting'], 'true')
    const radioGroup = firstRender.children[1]
    assert.equal(radioGroup.props.role, 'radiogroup')
    const [usedBtn, remBtn] = radioGroup.children
    assert.equal(usedBtn.props['aria-checked'], 'true')
    assert.equal(usedBtn.props['data-active'], 'true')
    assert.equal(remBtn.props['aria-checked'], 'false')

    // Click "Remaining" option
    remBtn.props.onClick()
    assert.equal(rowStorageMap.get(CONTEXT_METER_STORAGE_KEY), 'remaining')
    assert.equal(rowDispatched.length, 1)
    assert.equal(rowDispatched[0].type, CONTEXT_METER_EVENT_NAME)
    assert.equal(rowDispatched[0].detail, 'remaining')

    const secondRender = generalRowEntry.comp()
    const [usedBtn2, remBtn2] = secondRender.children[1].children
    assert.equal(usedBtn2.props['aria-checked'], 'false')
    assert.equal(remBtn2.props['aria-checked'], 'true')
    assert.equal(remBtn2.props['data-active'], 'true')

    for (const cleanup of effectCleanups) cleanup()
    assert.equal(rowListeners.get(CONTEXT_METER_EVENT_NAME)?.size ?? 0, 0)
    assert.equal(rowListeners.get('storage')?.size ?? 0, 0)
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
  }
})

describe('Offline custom background image routes & security gates', () => {
  const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const WEBP_BYTES = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ])
  const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary')

  it('detectImageMagic strictly allows PNG/JPEG/WebP/GIF and rejects SVG/HTML/empty/unknown', () => {
    assert.equal(detectImageMagic(PNG_BYTES)?.mimeType, 'image/png')
    assert.equal(detectImageMagic(JPEG_BYTES)?.mimeType, 'image/jpeg')
    assert.equal(detectImageMagic(WEBP_BYTES)?.mimeType, 'image/webp')
    assert.equal(detectImageMagic(GIF_BYTES)?.mimeType, 'image/gif')
    assert.equal(detectImageMagic(Buffer.alloc(0)), null)
    assert.equal(detectImageMagic(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null)
    assert.equal(detectImageMagic(Buffer.from('<html><body>hi</body></html>')), null)
    assert.equal(detectImageMagic(Buffer.from([0x00, 0x01, 0x02, 0x03])), null)
  })

  it('handles upload, magic-byte 415, 413 overflow, ETag/304/HEAD/Cache-Control, state spoofing defense, symlink rejection, and delete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-bg-'))
    let server = null
    try {
      const routes = new Map()
      let currentConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      const mockCtx = {
        reflect: {
          get(svc) {
            if (svc === 'webServer') {
              return {
                register(route) {
                  routes.set(route.path, route.handler)
                  return () => {}
                },
              }
            }
            if (svc === 'connection') return currentConn
            return undefined
          },
        },
        inject(_deps, cb) {
          cb(mockCtx)
        },
      }
      const { store } = applyHost(mockCtx, { dshHome: dir, maxBackgroundBytes: 1024 })

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end('not found')
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address()
      const base = `http://127.0.0.1:${port}`

      // 1. Fail-closed admission on background routes
      currentConn = undefined
      assert.equal((await fetch(`${base}${API_BACKGROUND_PATH}`, { method: 'PUT', body: PNG_BYTES })).status, 503)
      assert.equal((await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`)).status, 503)
      currentConn = { admit: () => ({ rejection: 401 }) }
      assert.equal((await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`)).status, 401)
      currentConn = { admit: () => ({ peer: { principal: { kind: 'guest' } } }) }
      assert.equal((await fetch(`${base}${API_BACKGROUND_PATH}`, { method: 'DELETE' })).status, 403)
      currentConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }

      // 2. GET /background/current when unset -> 404
      assert.equal((await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`)).status, 404)

      // 3. Reject SVG masquerading as image/png -> 415
      const svgRes = await fetch(`${base}${API_BACKGROUND_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      })
      assert.equal(svgRes.status, 415)

      // 4. Reject empty body -> 415
      const emptyRes = await fetch(`${base}${API_BACKGROUND_PATH}`, { method: 'PUT', body: new Uint8Array(0) })
      assert.equal(emptyRes.status, 415)

      // 5. Reject oversized upload (> 1024 bytes) -> 413
      const bigPng = Buffer.concat([PNG_BYTES, Buffer.alloc(1200, 0xaa)])
      const bigRes = await fetch(`${base}${API_BACKGROUND_PATH}`, { method: 'PUT', body: bigPng })
      assert.equal(bigRes.status, 413)

      // 6. Client PUT /state cannot forge background metadata when server has none
      const forgeNoBg = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          activeThemeId: 'dark-default',
          customPalette: null,
          background: {
            fileName: '../../etc/passwd',
            mimeType: 'text/html',
            revision: 'forged1234',
            opacity: 0.3,
          },
        }),
      })
      assert.equal(forgeNoBg.status, 200)
      assert.equal((await forgeNoBg.json()).background, null)

      // 7. Valid PNG upload succeeds with default blurPx=0 (VDI perf default)
      const upPng = await fetch(`${base}${API_BACKGROUND_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: PNG_BYTES,
      })
      assert.equal(upPng.status, 200)
      const state1 = await upPng.json()
      assert.equal(state1.background.fileName, 'custom-bg-' + state1.background.revision + '.png')
      assert.equal(state1.background.mimeType, 'image/png')
      assert.equal(state1.background.blurPx, 0)
      assert.equal(state1.background.opacity, 0.18)
      assert.equal(state1.background.surfaceOpacity, 0.88)
      const rev1 = state1.background.revision
      assert.match(rev1, /^[a-f0-9]{16}$/)

      // 8. GET /background/current: matching ?v= gets immutable, mismatched/absent gets no-store
      const curMatch = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}?v=${rev1}`)
      assert.equal(curMatch.status, 200)
      assert.equal(curMatch.headers.get('content-type'), 'image/png')
      assert.equal(curMatch.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(curMatch.headers.get('content-security-policy'), "default-src 'none'; sandbox")
      assert.equal(curMatch.headers.get('etag'), `"${rev1}"`)
      assert.equal(curMatch.headers.get('cache-control'), 'private, max-age=31536000, immutable')
      assert.deepEqual(Buffer.from(await curMatch.arrayBuffer()), PNG_BYTES)

      const curNoV = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`)
      assert.equal(curNoV.status, 200)
      assert.equal(curNoV.headers.get('cache-control'), 'no-store')

      const curWrongV = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}?v=stale999`)
      assert.equal(curWrongV.status, 200)
      assert.equal(curWrongV.headers.get('cache-control'), 'no-store')

      // 9. If-None-Match -> 304 zero body; HEAD -> 200 zero body
      const notMod = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}?v=${rev1}`, {
        headers: { 'if-none-match': `"${rev1}"` },
      })
      assert.equal(notMod.status, 304)
      assert.equal((await notMod.arrayBuffer()).byteLength, 0)

      const headRes = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}?v=${rev1}`, { method: 'HEAD' })
      assert.equal(headRes.status, 200)
      assert.equal(headRes.headers.get('content-length'), String(PNG_BYTES.length))
      assert.equal((await headRes.arrayBuffer()).byteLength, 0)

      // 10. PUT /state ignores spoofed fileName/mimeType/revision, rejects non-finite numbers, clamps ranges
      const badNum = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          activeThemeId: 'dark-default',
          customPalette: null,
          background: { opacity: 'NaN' },
        }),
      })
      assert.equal(badNum.status, 400)

      const clamped = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          activeThemeId: 'dark-default',
          customPalette: null,
          background: {
            fileName: 'custom-bg.gif',
            mimeType: 'image/gif',
            revision: 'spoofed',
            opacity: 9.9,
            blurPx: 120,
            surfaceOpacity: 0.1,
          },
        }),
      })
      assert.equal(clamped.status, 200)
      const clampedState = await clamped.json()
      assert.equal(clampedState.background.fileName, state1.background.fileName)
      assert.equal(clampedState.background.mimeType, 'image/png')
      assert.equal(clampedState.background.revision, rev1)
      assert.equal(clampedState.background.opacity, 0.4)
      assert.equal(clampedState.background.blurPx, 24)
      assert.equal(clampedState.background.surfaceOpacity, 0.78)

      const clampedMin = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          activeThemeId: 'dark-default',
          customPalette: null,
          background: { opacity: 0.01 },
        }),
      })
      assert.equal(clampedMin.status, 200)
      assert.equal((await clampedMin.json()).background.opacity, 0.04)

      // Restore 0.4 before WebP replacement assertion
      await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          activeThemeId: 'dark-default',
          customPalette: null,
          background: { opacity: 0.4 },
        }),
      })

      // 11. Uploading WebP cleans up old PNG & preserves slider settings
      const upWebp = await fetch(`${base}${API_BACKGROUND_PATH}`, { method: 'PUT', body: WEBP_BYTES })
      assert.equal(upWebp.status, 200)
      const state2 = await upWebp.json()
      assert.equal(state2.background.fileName, 'custom-bg-' + state2.background.revision + '.webp')
      assert.equal(state2.background.mimeType, 'image/webp')
      assert.notEqual(state2.background.revision, rev1)
      assert.equal(state2.background.opacity, 0.4)
      await assert.rejects(() => stat(join(dir, 'skins', 'backgrounds', state1.background.fileName)))
      assert.ok((await stat(join(dir, 'skins', 'backgrounds', state2.background.fileName))).isFile())

      // 12. External deletion returns 404 on GET /background/current
      await rm(join(dir, 'skins', 'backgrounds', state2.background.fileName))
      assert.equal((await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`)).status, 404)

      // 13. Symlink leaf attack is rejected with 403
      const outsideImg = join(dir, 'outside.webp')
      await writeFile(outsideImg, WEBP_BYTES)
      await symlink(outsideImg, join(dir, 'skins', 'backgrounds', state2.background.fileName))
      assert.equal((await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`)).status, 403)
      await rm(join(dir, 'skins', 'backgrounds', state2.background.fileName))

      assert.equal((await fetch(base + API_BACKGROUND_PATH, { method: 'PUT', body: GIF_BYTES })).status, 200)
      const write = store.writeStateDirect
      store.writeStateDirect = async () => { throw new Error('state write failed') }
      try {
        for (const method of ['DELETE', 'PUT']) {
          const failed = await fetch(base + API_BACKGROUND_PATH, { method, body: method === 'PUT' ? Buffer.concat([GIF_BYTES, GIF_BYTES]) : undefined })
          assert.equal(failed.status, 500)
          const prior = await fetch(base + API_BACKGROUND_CURRENT_PATH)
          assert.equal(prior.status, 200)
          assert.deepEqual(Buffer.from(await prior.arrayBuffer()), GIF_BYTES)
        }
      } finally { store.writeStateDirect = write }

      // 14. DELETE /background clears state cleanly
      const delRes = await fetch(`${base}${API_BACKGROUND_PATH}`, { method: 'DELETE' })
      assert.equal(delRes.status, 200)
      assert.equal((await delRes.json()).background, null)
      assert.equal((await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`)).status, 404)

      // 15. Symlinked parent directory (`skins/backgrounds`) is rejected on PUT
      await rm(join(dir, 'skins', 'backgrounds'), { recursive: true, force: true })
      const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-outside-bg-'))
      try {
        await symlink(outsideDir, join(dir, 'skins', 'backgrounds'))
        const symPut = await fetch(`${base}${API_BACKGROUND_PATH}`, { method: 'PUT', body: JPEG_BYTES })
        assert.equal(symPut.status, 403)
      } finally {
        await rm(outsideDir, { recursive: true, force: true })
      }
    } finally {
      if (server) {
        await new Promise((r) => server.close(r))
      }
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects symlinked $DSH_HOME, symlinked parent dir, symlinked target file, and no-O_NOFOLLOW identity mismatch in OfflineSkinsStateStore / atomicWriteJsonFile with zero outside writes', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'dsh-skins-state-sym-'))
    const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-skins-outside-'))
    const sampleState = {
      version: 2,
      activeThemeId: 'slate-dark',
      customPalette: null,
      background: null,
      updatedAt: new Date().toISOString(),
    }
    try {
      // 1. $DSH_HOME itself is a symlink -> reject, zero writes to outsideDir
      const symlinkDshHome = join(sandbox, 'dsh-home-link')
      await symlink(outsideDir, symlinkDshHome)
      const store1 = new OfflineSkinsStateStore(symlinkDshHome)
      await assert.rejects(() => store1.saveState(sampleState), /Symbolic links are not permitted/i)
      assert.deepEqual(await readdir(outsideDir), [], 'outsideDir must remain completely untouched')

      // 2. Parent directory of $DSH_HOME is a symlink -> reject, zero writes to outsideDir
      const symlinkParent = join(sandbox, 'parent-link')
      await symlink(outsideDir, symlinkParent)
      const nestedDshHome = join(symlinkParent, 'dsh-home')
      const store2 = new OfflineSkinsStateStore(nestedDshHome)
      await assert.rejects(() => store2.saveState(sampleState), /Symbolic links are not permitted/i)
      assert.deepEqual(await readdir(outsideDir), [], 'outsideDir must remain completely untouched when parent is symlink')

      // 3. Target state file itself is a symlink -> reject, outside target file untouched
      const realDshHome = join(sandbox, 'real-dsh-home')
      await mkdir(realDshHome, { recursive: true })
      const outsideTarget = join(outsideDir, 'precious.json')
      await writeFile(outsideTarget, '{"keep":"original"}\n', 'utf8')
      await symlink(outsideTarget, join(realDshHome, STATE_FILENAME))
      const store3 = new OfflineSkinsStateStore(realDshHome)
      await assert.rejects(() => store3.saveState(sampleState), /Symbolic links are not permitted/i)
      assert.equal(await readFile(outsideTarget, 'utf8'), '{"keep":"original"}\n', 'symlink target must not be overwritten')

      // 4. Platforms without O_NOFOLLOW (noFollowFlag: 0): handle/path (dev, ino) mismatch aborts with 0 writes and closes handle
      const cleanDshHome = join(sandbox, 'clean-dsh-home')
      await mkdir(cleanDshHome, { recursive: true })
      let writeCalls = 0
      let closed = false
      await assert.rejects(
        () =>
          atomicWriteJsonFile(join(cleanDshHome, STATE_FILENAME), sampleState, {
            rootDir: cleanDshHome,
            deps: {
              noFollowFlag: 0,
              open: async () => ({
                stat: async () => ({ isFile: () => true, dev: 1n, ino: 100n }),
                writeFile: async () => { writeCalls += 1 },
                sync: async () => {},
                close: async () => { closed = true },
              }),
              lstat: async (p) => {
                if (p.endsWith(STATE_FILENAME)) {
                  const err = new Error('ENOENT')
                  err.code = 'ENOENT'
                  throw err
                }
                return { isSymbolicLink: () => false, isFile: () => true, dev: 1n, ino: 999n }
              },
            },
          }),
        /identity changed/i,
      )
      assert.equal(writeCalls, 0, 'must perform 0 writes on handle identity mismatch')
      assert.equal(closed, true, 'must close handle in catch/finally')
    } finally {
      await rm(sandbox, { recursive: true, force: true })
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('serves HEAD and matching If-None-Match (304) with zero file body reads while preserving security headers and symlink/ENOENT checks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-bg-zeroread-'))
    const fsp = (await import('node:fs/promises')).default
    const { syncBuiltinESMExports } = await import('node:module')
    const origOpen = fsp.open
    let server = null
    let bodyReadCalls = 0
    try {
      const routes = new Map()
      const ownerConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      const mockCtx = {
        reflect: {
          get(svc) {
            if (svc === 'webServer') {
              return {
                register(route) {
                  routes.set(route.path, route.handler)
                  return () => {}
                },
              }
            }
            if (svc === 'connection') return ownerConn
            return undefined
          },
        },
        inject(_deps, cb) {
          cb(mockCtx)
        },
      }
      applyHost(mockCtx, { dshHome: dir, maxBackgroundBytes: 1024 * 1024 })

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end('not found')
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address()
      const base = `http://127.0.0.1:${port}`

      const bigPng = Buffer.concat([PNG_BYTES, Buffer.alloc(64 * 1024, 0x5a)])
      const up = await fetch(`${base}${API_BACKGROUND_PATH}`, { method: 'PUT', body: bigPng })
      assert.equal(up.status, 200)
      const { background } = await up.json()
      const rev = background.revision

      // Instrument fsp.open to count FileHandle.read() calls on the custom background file
      fsp.open = async (...args) => {
        const fh = await origOpen(...args)
        const target = String(args[0])
        if (target.endsWith(background.fileName)) {
          const origRead = fh.read.bind(fh)
          fh.read = async (...readArgs) => {
            bodyReadCalls += 1
            return origRead(...readArgs)
          }
        }
        return fh
      }
      syncBuiltinESMExports()

      // 1. HEAD -> 200 with full security + Content-Length headers and ZERO file body reads
      bodyReadCalls = 0
      const headRes = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}?v=${rev}`, { method: 'HEAD' })
      assert.equal(headRes.status, 200)
      assert.equal(headRes.headers.get('content-type'), 'image/png')
      assert.equal(headRes.headers.get('content-length'), String(bigPng.length))
      assert.equal(headRes.headers.get('etag'), `"${rev}"`)
      assert.equal(headRes.headers.get('cache-control'), 'private, max-age=31536000, immutable')
      assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(headRes.headers.get('content-security-policy'), "default-src 'none'; sandbox")
      assert.equal((await headRes.arrayBuffer()).byteLength, 0)
      assert.equal(bodyReadCalls, 0, 'HEAD must perform 0 file body reads')

      // 2. GET with matching If-None-Match -> 304 with full security headers and ZERO file body reads
      bodyReadCalls = 0
      const notModRes = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}?v=${rev}`, {
        headers: { 'if-none-match': `"${rev}"` },
      })
      assert.equal(notModRes.status, 304)
      assert.equal(notModRes.headers.get('content-type'), 'image/png')
      assert.equal(notModRes.headers.get('etag'), `"${rev}"`)
      assert.equal(notModRes.headers.get('cache-control'), 'private, max-age=31536000, immutable')
      assert.equal(notModRes.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(notModRes.headers.get('content-security-policy'), "default-src 'none'; sandbox")
      assert.equal((await notModRes.arrayBuffer()).byteLength, 0)
      assert.equal(bodyReadCalls, 0, 'If-None-Match 304 must perform 0 file body reads')

      // 3. GET with non-matching If-None-Match -> 200 and reads full body
      bodyReadCalls = 0
      const getRes = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}?v=${rev}`, {
        headers: { 'if-none-match': '"stale-etag"' },
      })
      assert.equal(getRes.status, 200)
      assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), bigPng)
      assert.ok(bodyReadCalls >= 1, 'GET on ETag miss must read file body')

      // 4. Symlink replacement is STILL rejected with 403 on HEAD and If-None-Match
      const bgPath = join(dir, 'skins', 'backgrounds', background.fileName)
      const outside = join(dir, 'outside.png')
      await writeFile(outside, PNG_BYTES)
      await rm(bgPath)
      await symlink(outside, bgPath)
      bodyReadCalls = 0
      assert.equal((await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, { method: 'HEAD' })).status, 403)
      assert.equal(
        (await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, { headers: { 'if-none-match': `"${rev}"` } })).status,
        403,
      )
      assert.equal(bodyReadCalls, 0)
    } finally {
      fsp.open = origOpen
      syncBuiltinESMExports()
      if (server) {
        await new Promise((r) => server.close(r))
      }
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('I6 regression: detects same-length in-place last-byte mutation, returns 200 with fresh strong ETag (never stale 304), while keeping 0 body reads when unmodified', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-skins-i6-etag-'))
    const fsp = (await import('node:fs/promises')).default
    const { syncBuiltinESMExports } = await import('node:module')
    const origOpen = fsp.open
    let bodyReadCalls = 0
    let server = null

    try {
      const routes = new Map()
      applyHost(
        {
          webServer: {
            register(route) {
              routes.set(route.path, route.handler)
              return () => routes.delete(route.path)
            },
          },
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
        },
        { dshHome: dir },
      )
      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (!handler) {
          res.writeHead(404)
          res.end()
          return
        }
        void handler(req, res)
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address()
      const base = `http://127.0.0.1:${port}`

      const originalPng = Buffer.concat([PNG_BYTES, Buffer.from('0123456789ABCDEF')])
      const putRes = await fetch(`${base}${API_BACKGROUND_PATH}`, {
        method: 'PUT',
        body: originalPng,
      })
      assert.equal(putRes.status, 200)
      const { background } = await putRes.json()
      const initialEtag = `"${background.revision}"`
      assert.ok(background.fileIdentity?.sha256, 'persisted background state must record fileIdentity.sha256')

      // Wrap fsp.open to count content reads while unmodified
      fsp.open = async (...args) => {
        const fh = await origOpen(...args)
        const origRead = fh.read.bind(fh)
        fh.read = async (...rArgs) => {
          bodyReadCalls += 1
          return origRead(...rArgs)
        }
        return fh
      }
      syncBuiltinESMExports()

      // Unmodified: HEAD and If-None-Match 304 must perform 0 body reads
      bodyReadCalls = 0
      const headRes = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, { method: 'HEAD' })
      assert.equal(headRes.status, 200)
      assert.equal(headRes.headers.get('etag'), initialEtag)
      const hit304 = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, {
        headers: { 'if-none-match': initialEtag },
      })
      assert.equal(hit304.status, 304)
      assert.equal(bodyReadCalls, 0, 'unmodified HEAD/304 must perform 0 body reads')

      // Mutate the last byte IN PLACE with identical length
      const bgPath = join(dir, 'skins', 'backgrounds', background.fileName)
      const mutatedPng = Buffer.from(originalPng)
      mutatedPng[mutatedPng.length - 1] ^= 0xff
      const fhMut = await origOpen(bgPath, 'r+')
      try {
        await fhMut.write(mutatedPng, 0, mutatedPng.length, 0)
        await fhMut.sync()
      } finally {
        await fhMut.close()
      }

      // Request with old ETag must NOT return stale 304; must return 200 + mutated bytes + fresh ETag
      const mutatedRes = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, {
        headers: { 'if-none-match': initialEtag },
      })
      assert.equal(mutatedRes.status, 200, 'in-place mutated background must not return stale 304')
      const freshEtag = mutatedRes.headers.get('etag')
      assert.ok(freshEtag && freshEtag !== initialEtag, `expected fresh ETag !== ${initialEtag}, got ${freshEtag}`)
      assert.deepEqual(Buffer.from(await mutatedRes.arrayBuffer()), mutatedPng)

      // Subsequent request with the NEW ETag returns 304 with 0 body reads (R2-I3)
      bodyReadCalls = 0
      const freshHit304 = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, {
        headers: { 'if-none-match': freshEtag },
      })
      assert.equal(freshHit304.status, 304)
      assert.equal(freshHit304.headers.get('etag'), freshEtag)
      assert.equal(bodyReadCalls, 0, 'steady-state 304 after in-place mutation must perform 0 body reads')

      // Subsequent HEAD after in-place mutation also performs 0 body reads (R2-I3)
      const freshHead = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, { method: 'HEAD' })
      assert.equal(freshHead.status, 200)
      assert.equal(freshHead.headers.get('etag'), freshEtag)
      assert.equal(Number(freshHead.headers.get('content-length')), mutatedPng.length)
      assert.equal(bodyReadCalls, 0, 'steady-state HEAD after in-place mutation must perform 0 body reads')

      // Repeated steady-state 304 + HEAD burst must remain strictly 0 body reads
      for (let i = 0; i < 10; i += 1) {
        const r304 = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, {
          headers: { 'if-none-match': freshEtag },
        })
        assert.equal(r304.status, 304)
        const rHead = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, { method: 'HEAD' })
        assert.equal(rHead.status, 200)
      }
      assert.equal(bodyReadCalls, 0, 'repeated steady-state 304/HEAD after in-place mutation must remain 0 body reads')

      // Replacing image via PUT invalidates the verified identity cache cleanly
      const replacementPng = Buffer.concat([PNG_BYTES, Buffer.from('REPLACEMENT_BODY_999')])
      const putRes2 = await fetch(`${base}${API_BACKGROUND_PATH}`, {
        method: 'PUT',
        body: replacementPng,
      })
      assert.equal(putRes2.status, 200)
      const { background: bg2 } = await putRes2.json()
      const replacedEtag = `"${bg2.revision}"`
      assert.notEqual(replacedEtag, freshEtag)

      bodyReadCalls = 0
      const replacedHead = await fetch(`${base}${API_BACKGROUND_CURRENT_PATH}`, { method: 'HEAD' })
      assert.equal(replacedHead.status, 200)
      assert.equal(replacedHead.headers.get('etag'), replacedEtag)
      assert.equal(bodyReadCalls, 0, 'HEAD after PUT replacement must perform 0 body reads')
    } finally {
      fsp.open = origOpen
      syncBuiltinESMExports()
      if (server) {
        await new Promise((r) => server.close(r))
      }
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Interface motion (data-motion="off") preference, first-frame sync, host persistence & Appearance UI', () => {
  it('normalizes, persists, broadcasts, applies html[data-motion="off"] synchronously on first frame, and toggles via settings.general.item', async () => {
    assert.equal(normalizeMotionPreference('off'), 'off')
    assert.equal(normalizeMotionPreference('standard'), 'standard')
    assert.equal(normalizeMotionPreference('invalid'), 'standard')
    assert.equal(normalizeMotionPreference(null), 'standard')

    const map = new Map()
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, String(v)),
    }
    const listeners = new Map()
    const dispatched = []
    const fakeWin = {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent(ev) {
        dispatched.push(ev)
        for (const fn of listeners.get(ev.type) ?? []) fn(ev)
        return true
      },
    }

    const doc = createMockDocument()
    assert.equal(readMotionPreference(storage), 'standard')
    const observed = []
    const unsub = subscribeMotionPreference((m) => observed.push(m), fakeWin, storage)

    assert.equal(writeMotionPreference('off', storage, fakeWin), 'off')
    assert.equal(map.get(MOTION_STORAGE_KEY), 'off')
    assert.equal(readMotionPreference(storage), 'off')
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0].type, MOTION_EVENT_NAME)
    assert.deepEqual(observed, ['off'])

    applyMotionPreferenceToDocument(doc, 'off')
    assert.equal(doc.documentElement.getAttribute('data-motion'), 'off')
    applyMotionPreferenceToDocument(doc, 'standard')
    assert.equal(doc.documentElement.getAttribute('data-motion'), null)
    unsub()

    // First-frame synchronous applyClient restores html[data-motion="off"] immediately
    const prevDoc = globalThis.document
    const prevStorage = globalThis.localStorage
    const prevWindow = globalThis.window
    const prevReact = globalThis.__DSH_TEST_REACT__
    const prevFetch = globalThis.fetch

    const liveStorageMap = new Map([[MOTION_STORAGE_KEY, 'off']])
    const liveDoc = createMockDocument()
    const liveListeners = new Map()
    const putCalls = []
    globalThis.document = liveDoc
    globalThis.localStorage = {
      getItem: (k) => liveStorageMap.get(k) ?? null,
      setItem: (k, v) => liveStorageMap.set(k, String(v)),
      removeItem: (k) => liveStorageMap.delete(k),
    }
    globalThis.window = {
      addEventListener(type, fn) {
        if (!liveListeners.has(type)) liveListeners.set(type, new Set())
        liveListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        liveListeners.get(type)?.delete(fn)
      },
      dispatchEvent(ev) {
        for (const fn of liveListeners.get(ev.type) ?? []) fn(ev)
        return true
      },
    }
    let resolveNextPut = null
    const nextPutSettled = () =>
      new Promise((resolve) => {
        resolveNextPut = resolve
      })
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'PUT') {
        putCalls.push({ url, body: JSON.parse(String(init.body)) })
        const resp = new Response(JSON.stringify({ ok: true }), { status: 200 })
        const origJson = resp.json.bind(resp)
        resp.json = async () => {
          const parsed = await origJson()
          setImmediate(() => {
            const done = resolveNextPut
            resolveNextPut = null
            done?.()
          })
          return parsed
        }
        return resp
      }
      return new Response('{}', { status: 404 })
    }

    let motionState = null
    let hasMotionState = false
    const cleanups = []
    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children }
      },
      useState(init) {
        if (!hasMotionState) {
          motionState = typeof init === 'function' ? init() : init
          hasMotionState = true
        }
        return [
          motionState,
          (next) => {
            motionState = typeof next === 'function' ? next(motionState) : next
          },
        ]
      },
      useEffect(fn) {
        const c = fn()
        if (typeof c === 'function') cleanups.push(c)
      },
      useCallback(fn) {
        return fn
      },
    }

    try {
      const registered = []
      applyClient({
        slots: {
          inject(_name, fn) {
            fn()
          },
          register(spec, comp) {
            registered.push({ spec, comp })
          },
        },
        locale: {
          getSnapshot: () => ({ active: 'zh' }),
          register() {},
        },
      })

      assert.equal(
        liveDoc.documentElement.getAttribute('data-motion'),
        'off',
        'applyClient must synchronously apply html[data-motion="off"] on first frame',
      )

      const motionRow = registered.find((r) => r.spec.id === MOTION_SETTING_ID)
      assert.ok(motionRow)
      const tree1 = motionRow.comp()
      assert.equal(tree1.props['data-motion-setting'], 'true')
      const [stdBtn, offBtn] = tree1.children[1].children
      assert.equal(stdBtn.props['data-motion-option'], 'standard')
      assert.equal(offBtn.props['data-motion-option'], 'off')
      assert.equal(offBtn.props['aria-checked'], 'true')

      // Switch to standard (queued incrementally to Host)
      const firstPutDone = nextPutSettled()
      stdBtn.props.onClick()
      await firstPutDone
      assert.equal(liveStorageMap.get(MOTION_STORAGE_KEY), 'standard')
      assert.equal(liveDoc.documentElement.getAttribute('data-motion'), null)
      assert.deepEqual(putCalls.at(-1)?.body, { motion: 'standard' })

      // Switch back to off
      const secondPutDone = nextPutSettled()
      offBtn.props.onClick()
      await secondPutDone
      assert.equal(liveStorageMap.get(MOTION_STORAGE_KEY), 'off')
      assert.equal(liveDoc.documentElement.getAttribute('data-motion'), 'off')
      assert.deepEqual(putCalls.at(-1)?.body, { motion: 'off' })

      for (const c of cleanups) c()
    } finally {
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
      if (prevStorage === undefined) delete globalThis.localStorage
      else globalThis.localStorage = prevStorage
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
      if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
      else globalThis.__DSH_TEST_REACT__ = prevReact
      if (prevFetch === undefined) delete globalThis.fetch
      else globalThis.fetch = prevFetch
    }
  })

  it('persists motion preference via Host GET/PUT /state and rejects invalid motion values', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-motion-host-'))
    let server = null
    try {
      const routes = new Map()
      applyHost(
        {
          webServer: {
            register(route) {
              routes.set(route.path, route.handler)
              return () => {}
            },
          },
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
        },
        { dshHome: dir },
      )
      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address()
      const base = `http://127.0.0.1:${port}`

      const initial = await (await fetch(`${base}${API_STATE_PATH}`)).json()
      assert.equal(initial.motion, 'standard')

      const badRes = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activeThemeId: 'dark-default', customPalette: null, motion: 'turbo' }),
      })
      assert.equal(badRes.status, 400)

      const okRes = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activeThemeId: 'light-default', customPalette: null, motion: 'off' }),
      })
      assert.equal(okRes.status, 200)
      assert.equal((await okRes.json()).motion, 'off')

      // Subsequent PUT omitting motion preserves persisted 'off'
      const preserveRes = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activeThemeId: 'dark-default', customPalette: null }),
      })
      assert.equal(preserveRes.status, 200)
      assert.equal((await preserveRes.json()).motion, 'off')
    } finally {
      if (server) await new Promise((r) => server.close(r))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('renders refactored Appearance UI: 2 flagship 120px cards, collapsible classic 8, 5 quick accents, invalid-hex red border & 5 WCAG rows', () => {
    const prevReact = globalThis.__DSH_TEST_REACT__
    const instanceHooks = new Map()
    let activeKey = ''
    let stateIdx = 0
    let refIdx = 0

    const getBucket = (key) => {
      if (!instanceHooks.has(key)) {
        instanceHooks.set(key, { states: [], refs: [] })
      }
      return instanceHooks.get(key)
    }

    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children: children.flat() }
      },
      memo(comp) {
        return comp
      },
      useState(init) {
        const b = getBucket(activeKey)
        const idx = stateIdx++
        if (idx >= b.states.length) {
          b.states.push(typeof init === 'function' ? init() : init)
        }
        return [
          b.states[idx],
          (next) => {
            b.states[idx] = typeof next === 'function' ? next(b.states[idx]) : next
          },
        ]
      },
      useEffect() {},
      useMemo(fn) {
        return fn()
      },
      useCallback(fn) {
        return fn
      },
      useRef(init) {
        const b = getBucket(activeKey)
        const idx = refIdx++
        if (idx >= b.refs.length) b.refs.push({ current: init })
        return b.refs[idx]
      },
    }

    const expandTree = (node, path = 'root') => {
      if (!node || typeof node !== 'object') return node
      if (typeof node.type === 'function') {
        activeKey = `${path}:${node.type.name || 'fn'}`
        stateIdx = 0
        refIdx = 0
        const rendered = node.type(node.props)
        return expandTree(rendered, activeKey)
      }
      if (Array.isArray(node.children)) {
        return {
          ...node,
          children: node.children.map((ch, idx) => expandTree(ch, `${path}.${idx}`)),
        }
      }
      return node
    }

    const findNodes = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc
      if (pred(node)) acc.push(node)
      if (Array.isArray(node.children)) {
        for (const ch of node.children) findNodes(ch, pred, acc)
      }
      return acc
    }

    try {
      const registered = []
      applyClient({
        slots: {
          inject(_name, fn) {
            fn()
          },
          register(spec, comp) {
            registered.push({ spec, comp })
          },
        },
        locale: {
          getSnapshot: () => ({ active: 'zh' }),
          register() {},
        },
      })
      const appearance = registered.find((r) => r.spec.id === SETTINGS_SECTION_ID && r.spec.name === 'settings.section')
      assert.ok(appearance)

      const renderOnce = () => expandTree({ type: appearance.comp, props: {}, children: [] }, 'appearance')

      const tree1 = renderOnce()
      // 2 flagship cards with 120px mini previews
      const flagshipCards = findNodes(tree1, (n) => Boolean(n.props?.['data-flagship-card']))
      assert.equal(flagshipCards.length, 2)
      assert.deepEqual(flagshipCards.map((n) => n.props['data-flagship-card']), ['light-default', 'dark-default'])
      assert.match(UI_CSS, /\.dsh-os-mini-preview\s*\{[^}]*height:\s*120px;/s)

      // Save button starts disabled when flagship theme has no edits (I1)
      const saveBtn1 = findNodes(tree1, (n) => n.props?.['data-save-palette'] === 'true')[0]
      assert.ok(saveBtn1)
      assert.equal(saveBtn1.props.disabled, true, 'Save button must be disabled when flagship theme is unmodified')

      // Classic 8 starts collapsed with 8 color dots
      const classicToggle = findNodes(tree1, (n) => n.props?.['data-classic-toggle'] === 'true')[0]
      assert.ok(classicToggle)
      assert.equal(classicToggle.props['aria-expanded'], 'false')
      assert.equal(findNodes(tree1, (n) => n.props?.className === 'dsh-os-dot').length, 8)
      assert.equal(findNodes(tree1, (n) => Boolean(n.props?.['data-classic-card'])).length, 0)

      // Expand Classic 8 -> renders 8 preset cards (3 light + 5 dark)
      classicToggle.props.onClick()
      const tree2 = renderOnce()
      assert.equal(findNodes(tree2, (n) => Boolean(n.props?.['data-classic-card'])).length, 8)
      assert.match(UI_CSS, /\.dsh-os-classic-grid\s*\{[^}]*repeat\(5,\s*minmax\(0,\s*1fr\)\);/s)

      // 5 quick accents
      const accentBtns = findNodes(tree2, (n) => Boolean(n.props?.['data-quick-accent']))
      assert.equal(accentBtns.length, 5)

      // 5 WCAG contrast rows
      const wcagRows = findNodes(tree2, (n) => Boolean(n.props?.['data-wcag-row']))
      assert.equal(wcagRows.length, 5)

      // 3-tier reading width switch in Appearance page
      const readingWidthRow = findNodes(tree2, (n) => n.props?.['data-reading-width-setting'] === 'true')[0]
      assert.ok(readingWidthRow, 'Appearance page must render Conversation Reading Width 3-way selector')
      const rwBtns = findNodes(readingWidthRow, (n) => Boolean(n.props?.['data-reading-width-option']))
      assert.deepEqual(
        rwBtns.map((b) => b.props['data-reading-width-option']),
        ['standard', 'wide', 'full'],
      )
      assert.equal(rwBtns[0].props['aria-checked'], 'true')

      // Invalid hex shows red-border data-invalid="true", disables Save, and does not mutate draftPalette (I4)
      const bgHexInput = findNodes(tree2, (n) => n.props?.['data-hex-input'] === 'bg')[0]
      const bgPickerBefore = findNodes(tree2, (n) => n.props?.['data-color-picker'] === 'bg')[0].props.value
      bgHexInput.props.onChange({ target: { value: '#zzzzzz' } })
      const tree3 = renderOnce()
      const bgHexAfter = findNodes(tree3, (n) => n.props?.['data-hex-input'] === 'bg')[0]
      const bgPickerAfter = findNodes(tree3, (n) => n.props?.['data-color-picker'] === 'bg')[0]
      const saveBtn3 = findNodes(tree3, (n) => n.props?.['data-save-palette'] === 'true')[0]
      assert.equal(bgHexAfter.props['data-invalid'], 'true')
      assert.equal(bgHexAfter.props['aria-invalid'], 'true')
      assert.equal(bgPickerAfter.props.value, bgPickerBefore, 'Invalid hex must not overwrite applied palette')
      assert.equal(saveBtn3.props.disabled, true, 'Invalid hex must disable Save button')
    } finally {
      if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
      else globalThis.__DSH_TEST_REACT__ = prevReact
    }
  })
})

describe('Milestone 1 Codex review remediation regressions (B1-B3, I1-I9)', () => {
  it('B1: rejects unreadable custom palettes on client & Host, skips unreadable local JSON, keeps legacy disk file readable via fallback, and guarantees quick accents across boundary backgrounds', async () => {
    // 1. Three classic unreadable counterexamples (white-on-white + #777, black-on-black + #777, mid-gray accent)
    const counterexamples = [
      { appearance: 'light', bg: '#ffffff', bgElevated: '#f5f5f5', fg: '#ffffff', accent: '#777777' },
      { appearance: 'dark', bg: '#000000', bgElevated: '#111111', fg: '#000000', accent: '#777777' },
      { appearance: 'dark', bg: '#161618', bgElevated: '#111113', fg: '#ececee', accent: '#777777' },
    ]
    for (const bad of counterexamples) {
      const check = validatePaletteContrast(derivePaletteTokens(bad))
      assert.equal(check.ok, false, `expected contrast failure for ${JSON.stringify(bad)}`)
      const stateCheck = validateAppearanceStateUpdate({
        activeThemeId: CUSTOM_THEME_ID,
        customPalette: bad,
      })
      assert.equal(stateCheck.ok, false, `Host validation must reject unreadable ${JSON.stringify(bad)}`)
    }

    // 2. Quick accent boundary luminance sweep (including #999999 dark base + ink-blue regression)
    const boundaryBgs = ['#000000', '#161618', '#555555', '#777777', '#888888', '#999999', '#cccccc', '#fbfbf9', '#ffffff']
    for (const bg of boundaryBgs) {
      for (const appearance of ['dark', 'light']) {
        for (const preset of QUICK_ACCENT_PRESETS) {
          const hex = resolveQuickAccent(preset.lightHex, appearance, bg)
          const rBg = contrastRatio(hex, bg)
          const rFg = contrastRatio(pickAccentFg(hex), hex)
          assert.ok(
            rBg >= 3.0 && rFg >= 4.5,
            `quick accent ${preset.id} on ${appearance}/${bg} -> ${hex} failed (accent/bg=${rBg.toFixed(3)}, fg/accent=${rFg.toFixed(3)})`,
          )
        }
      }
    }

    // 3. Host HTTP rejects unreadable custom PUT with 400, skin-loader skips unreadable local JSON,
    // and legacy unreadable persisted file is read back without deletion + rendered with safe fallback.
    const dir = await mkdtemp(join(tmpdir(), 'dsh-skins-b1-'))
    let server = null
    try {
      const skinsDir = join(dir, 'skins')
      await mkdir(skinsDir, { recursive: true })
      await writeFile(
        join(skinsDir, 'unreadable.json'),
        JSON.stringify({
          name: 'Unreadable White',
          appearance: 'light',
          bg: '#ffffff',
          bgElevated: '#f5f5f5',
          fg: '#ffffff',
          accent: '#777777',
        }),
      )
      const scanned = await scanLocalJsonThemes(skinsDir)
      assert.equal(scanned.themes.length, 0)
      assert.equal(scanned.skippedFiles.length, 1)
      assert.match(scanned.skippedFiles[0].reason, /WCAG contrast/i)

      // Seed a legacy unreadable custom palette directly on disk
      const legacyPayload = {
        version: 2,
        activeThemeId: CUSTOM_THEME_ID,
        customPalette: counterexamples[0],
        background: null,
        motion: 'standard',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
      await writeFile(join(dir, STATE_FILENAME), JSON.stringify(legacyPayload))

      const routes = new Map()
      const { store } = applyHost(
        {
          webServer: {
            register(route) {
              routes.set(route.path, route.handler)
              return () => {}
            },
          },
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
        },
        { dshHome: dir },
      )

      // Legacy file is still readable without deleting/corrupting disk file
      const loadedLegacy = await store.getState()
      assert.equal(loadedLegacy.activeThemeId, CUSTOM_THEME_ID)
      assert.equal(loadedLegacy.customPalette?.bg, '#ffffff')

      // Client render fallback safely uses flagship light-default tokens instead of white-on-white
      const fallbackRes = resolveRenderablePaletteTokens(counterexamples[0], { enforceReadableFallback: true })
      assert.equal(fallbackRes.fellBack, true)
      assert.equal(fallbackRes.tokens.bg, '#fbfbf9')
      assert.equal(fallbackRes.tokens.fg, '#1c1b19')

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const base = `http://127.0.0.1:${server.address().port}`

      for (const bad of counterexamples) {
        const res = await fetch(`${base}${API_STATE_PATH}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ activeThemeId: CUSTOM_THEME_ID, customPalette: bad }),
        })
        assert.equal(res.status, 400, `Host PUT /state must return 400 for unreadable palette ${JSON.stringify(bad)}`)
      }

      // B1 repro 2: switching to a builtin theme while omitting customPalette preserves legacy customPalette on disk
      const switchRes = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activeThemeId: 'dark-default' }),
      })
      assert.equal(switchRes.status, 200)
      const afterSwitch = await store.getState()
      assert.equal(afterSwitch.activeThemeId, 'dark-default')
      assert.deepEqual(
        afterSwitch.customPalette,
        counterexamples[0],
        'Switching to dark-default without customPalette must preserve legacy customPalette on disk',
      )

      // Omitting customPalette when activeThemeId is "custom" must still be rejected with 400
      const customWithoutPalette = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activeThemeId: CUSTOM_THEME_ID }),
      })
      assert.equal(customWithoutPalette.status, 400)
    } finally {
      if (server) await new Promise((r) => server.close(r))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('B2 + I9: incremental motion update preserves Host local-my & legacy 0.45 background opacity, and delayed startup GET never reverts rapid motion toggles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-skins-b2-i9-'))
    let server = null
    const prevDoc = globalThis.document
    const prevStorage = globalThis.localStorage
    const prevWindow = globalThis.window
    const prevReact = globalThis.__DSH_TEST_REACT__
    const prevFetch = globalThis.fetch

    try {
      // Seed Host disk state with activeThemeId='local-my' + legacy opacity=0.45 + motion='standard'
      await writeFile(
        join(dir, STATE_FILENAME),
        JSON.stringify({
          version: 2,
          activeThemeId: 'local-my',
          customPalette: null,
          background: {
            fileName: 'custom-bg-1122334455667788.png',
            mimeType: 'image/png',
            revision: '1122334455667788',
            opacity: 0.45,
            blurPx: 0,
            surfaceOpacity: 0.88,
          },
          motion: 'standard',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      )

      const routes = new Map()
      const { store } = applyHost(
        {
          webServer: {
            register(route) {
              routes.set(route.path, route.handler)
              return () => {}
            },
          },
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
        },
        { dshHome: dir },
      )
      // Reading legacy disk state preserves 0.45 verbatim
      const initialDisk = await store.getState()
      assert.equal(initialDisk.activeThemeId, 'local-my')
      assert.equal(initialDisk.background?.opacity, 0.45)
      assert.equal(BG_LEGACY_OPACITY_MAX, 0.45)
      assert.equal(BG_OPACITY_MAX, 0.4)

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const base = `http://127.0.0.1:${server.address().port}`
      const realFetch = globalThis.fetch

      // Controlled delayed startup GET mock backed by the real Host server!
      let releaseDelayedStartupGet = null
      let startupGetCaptured = false
      let resolveStartupGetCaptured = null
      const startupGetParked = new Promise((r) => {
        resolveStartupGetCaptured = r
      })
      let resolveStartupGetDone = null
      const startupGetDone = new Promise((r) => {
        resolveStartupGetDone = r
      })
      let resolveStartupHeadDone = null
      const startupHeadDone = new Promise((r) => {
        resolveStartupHeadDone = r
      })
      let completedPutCount = 0
      let resolveThreePutsDone = null
      const threePutsDone = new Promise((r) => {
        resolveThreePutsDone = r
      })
      const putPayloads = []

      __resetOfflineSkinsSyncStateForTest()
      const emptyStorageMap = new Map()
      const liveDoc = createMockDocument()
      const liveListeners = new Map()
      globalThis.document = liveDoc
      globalThis.localStorage = {
        getItem: (k) => emptyStorageMap.get(k) ?? null,
        setItem: (k, v) => emptyStorageMap.set(k, String(v)),
        removeItem: (k) => emptyStorageMap.delete(k),
      }
      globalThis.window = {
        addEventListener(type, fn) {
          if (!liveListeners.has(type)) liveListeners.set(type, new Set())
          liveListeners.get(type).add(fn)
        },
        removeEventListener(type, fn) {
          liveListeners.get(type)?.delete(fn)
        },
        dispatchEvent(ev) {
          for (const fn of liveListeners.get(ev.type) ?? []) fn(ev)
          return true
        },
      }
      globalThis.fetch = async (url, init) => {
        const u = String(url)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (u.endsWith('/state') && method === 'GET' && !startupGetCaptured) {
          startupGetCaptured = true
          // Read stale snapshot BEFORE user clicks toggle, then hold response until after toggles finish
          const staleResp = await realFetch(`${base}${API_STATE_PATH}`)
          const staleText = await staleResp.text()
          await new Promise((resolve) => {
            releaseDelayedStartupGet = resolve
            resolveStartupGetCaptured?.()
          })
          const resp = new Response(staleText, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
          const origJson = resp.json.bind(resp)
          resp.json = async () => {
            const parsed = await origJson()
            setImmediate(() => resolveStartupGetDone?.())
            return parsed
          }
          return resp
        }
        if (u.endsWith('/state') && (method === 'PUT' || method === 'PATCH')) {
          putPayloads.push(JSON.parse(String(init.body)))
          const resp = await realFetch(`${base}${API_STATE_PATH}`, {
            method,
            headers: { 'content-type': 'application/json' },
            body: init.body,
          })
          completedPutCount += 1
          if (completedPutCount === 3) {
            const origJson = resp.json.bind(resp)
            resp.json = async () => {
              const parsed = await origJson()
              setImmediate(() => resolveThreePutsDone?.())
              return parsed
            }
          }
          return resp
        }
        if (u.includes('/background/current')) {
          setImmediate(() => resolveStartupHeadDone?.())
          return new Response(null, { status: 200 })
        }
        if (u.endsWith('/catalog')) {
          return realFetch(`${base}${API_CATALOG_PATH}`)
        }
        return new Response('{}', { status: 404 })
      }

      let motionState = null
      let hasState = false
      const cleanups = []
      globalThis.__DSH_TEST_REACT__ = {
        createElement(type, props, ...children) {
          return { type, props: props ?? {}, children }
        },
        useState(init) {
          if (!hasState) {
            motionState = typeof init === 'function' ? init() : init
            hasState = true
          }
          return [
            motionState,
            (next) => {
              motionState = typeof next === 'function' ? next(motionState) : next
            },
          ]
        },
        useEffect(fn) {
          const c = fn()
          if (typeof c === 'function') cleanups.push(c)
        },
        useCallback(fn) {
          return fn
        },
      }

      const registered = []
      applyClient({
        slots: {
          inject(_name, fn) {
            fn()
          },
          register(spec, comp) {
            registered.push({ spec, comp })
          },
        },
        locale: {
          getSnapshot: () => ({ active: 'zh' }),
          register() {},
        },
      })

      // Deterministic barrier: wait until startup GET is parked in flight
      await startupGetParked
      assert.equal(startupGetCaptured, true)

      const motionRow = registered.find((r) => r.spec.id === MOTION_SETTING_ID)
      const tree = motionRow.comp()
      const [stdBtn, offBtn] = tree.children[1].children

      // Rapid consecutive toggles while startup GET is still in flight: off -> standard -> off
      offBtn.props.onClick()
      stdBtn.props.onClick()
      offBtn.props.onClick()
      await threePutsDone

      // Every motion PUT must be incremental `{ motion }` only — never sending `activeThemeId: 'dark-default'`
      assert.deepEqual(putPayloads, [{ motion: 'off' }, { motion: 'standard' }, { motion: 'off' }])

      // Host MUST still have activeThemeId='local-my', legacy opacity=0.45, and final motion='off'
      const afterToggleHost = await store.getState()
      assert.equal(afterToggleHost.activeThemeId, 'local-my')
      assert.equal(afterToggleHost.background?.opacity, 0.45, 'toggling motion must never truncate legacy 0.45 opacity')
      assert.equal(afterToggleHost.motion, 'off')
      assert.equal(liveDoc.documentElement.getAttribute('data-motion'), 'off')
      assert.equal(emptyStorageMap.get(MOTION_STORAGE_KEY), 'off')

      // Now release the stale delayed startup GET (which carried motion='standard')
      releaseDelayedStartupGet()
      await startupGetDone
      await startupHeadDone

      // Stale GET MUST NOT revert data-motion or localStorage back to 'standard'
      assert.equal(liveDoc.documentElement.getAttribute('data-motion'), 'off')
      assert.equal(emptyStorageMap.get(MOTION_STORAGE_KEY), 'off')

      // Rendering legacy 0.45 opacity preserves 0.45 in CSS variable
      applyCustomBackgroundToDocument(liveDoc, afterToggleHost.background)
      assert.equal(liveDoc.documentElement.style.getPropertyValue('--dsh-custom-bg-opacity'), '0.45')

      // Updating blurPx alone preserves legacy 0.45; explicitly updating opacity clamps to 0.40
      const blurOnlyRes = await realFetch(`${base}${API_STATE_PATH}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ background: { blurPx: 6 } }),
      })
      assert.equal(blurOnlyRes.status, 200)
      assert.equal((await blurOnlyRes.json()).background.opacity, 0.45)

      const activeSliderRes = await realFetch(`${base}${API_STATE_PATH}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ background: { opacity: 0.55 } }),
      })
      assert.equal(activeSliderRes.status, 200)
      assert.equal((await activeSliderRes.json()).background.opacity, 0.4)

      for (const c of cleanups) c()
    } finally {
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
      if (prevStorage === undefined) delete globalThis.localStorage
      else globalThis.localStorage = prevStorage
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
      if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
      else globalThis.__DSH_TEST_REACT__ = prevReact
      if (prevFetch === undefined) delete globalThis.fetch
      else globalThis.fetch = prevFetch
      if (server) await new Promise((r) => server.close(r))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('B3.3 + I7 + I8 + I9: verifies motion-off peek selector, attachment spinner/drop-mask guardrails, nested step-process exclusion, and custom-bg CSS cascade specificity', () => {
    // B3.3: peek transition is gated on html:not([data-motion="off"])
    assert.match(MINIMAL_SHELL_CSS, /html:not\(\[data-motion="off"\]\)\[data-dsh-peek-shell="true"\]/)
    assert.ok(
      !/html\[data-dsh-peek-shell="true"\][^{]*\{[^}]*transition:\s*opacity/s.test(MINIMAL_SHELL_CSS),
      'unconditional peek rule must not set transition: opacity !important when data-motion="off"',
    )

    // I7: VDI default guardrails cover upstream attachment spinners & drop-overlay fade-in without hardcoding CSS hashes
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme] [class*="_spinner"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme] [role="status"][class*="_mask"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme] [data-dsh-boot-spinner]'))

    // I8 + R2-N2: 760px selectors exclude nested [data-step-process-body], [data-step-process-content], and nested [class*="embeddedBody"] descendants
    assert.ok(
      MINIMAL_SHELL_CSS.includes(
        ':not([data-step-process-body]):not([class*="embeddedBody"]):not([class*="embeddedBody"] *):has(> [data-chat-flow]:not([data-step-process-content]))',
      ),
    )
    assert.ok(
      MINIMAL_SHELL_CSS.includes(
        '[data-conversation-scroll]:not([class*="embeddedBody"]):not([class*="embeddedBody"] *) {',
      ),
    )

    // I9: CUSTOM_BACKGROUND_CSS includes darwin+dark high-specificity selectors and trails builtin themes in renderAllBuiltinThemesCss()
    assert.ok(
      CUSTOM_BACKGROUND_CSS.includes(
        'html[data-platform="darwin"][data-dsh-theme][data-dsh-bg="custom"] body[data-ds-dark-theme]',
      ),
    )
    const allCss = renderAllBuiltinThemesCss()
    assert.ok(
      allCss.lastIndexOf('data-dsh-bg="custom"') > allCss.lastIndexOf('data-dsh-theme="dark-default"'),
      'CUSTOM_BACKGROUND_CSS must appear after builtin theme rules so color-mix() wins the cascade',
    )
  })

  it('I1 + I2: resolves active palette across builtin/custom/local JSON and preserves flagship hand-tuned tokens via sameCorePalette', () => {
    const paper = getBuiltinThemeById('light-default')
    assert.ok(paper)
    const matched = findMatchingBuiltinTheme({
      appearance: paper.appearance,
      bg: paper.bg.toUpperCase(),
      bgElevated: paper.bgElevated,
      fg: paper.fg,
      accent: paper.accent,
    })
    assert.equal(matched?.id, 'light-default')
    assert.equal(sameCorePalette(paper, matched), true)

    const localThemes = [
      {
        id: 'local-my',
        name: 'My Local',
        fileName: 'my.json',
        appearance: 'dark',
        bg: '#141a1e',
        bgElevated: '#0f1418',
        fg: '#e4eef5',
        accent: '#56b6c2',
      },
    ]
    const resolved = resolveActiveCorePalette(
      { activeThemeId: 'local-my', customPalette: null },
      localThemes,
    )
    assert.deepEqual(resolved, {
      appearance: 'dark',
      bg: '#141a1e',
      bgElevated: '#0f1418',
      fg: '#e4eef5',
      accent: '#56b6c2',
    })

    // R2-I1: unresolved local-* without cached snapshot reports resolved=false; cached snapshot resolves immediately
    assert.equal(isActivePaletteResolved({ activeThemeId: 'local-my', customPalette: null }, []), false)
    assert.equal(isActivePaletteResolved({ activeThemeId: 'local-my', customPalette: null }, localThemes), true)
    const cachedSnap = {
      id: 'local-my',
      palette: {
        appearance: 'dark',
        bg: '#141a1e',
        bgElevated: '#0f1418',
        fg: '#e4eef5',
        accent: '#56b6c2',
      },
    }
    assert.equal(
      isActivePaletteResolved({ activeThemeId: 'local-my', customPalette: null, localPaletteSnapshot: cachedSnap }, []),
      true,
    )
    assert.equal(
      resolveActiveCorePalette({ activeThemeId: 'local-my', customPalette: null, localPaletteSnapshot: cachedSnap }, [])
        .bg,
      '#141a1e',
    )
  })
})

describe('v0.2.6 readingWidth persistence, wide-table breakout CSS, and table-expand module contracts', () => {
  it('persists readingWidth via Host GET/PUT/PATCH, rejects invalid values, and preserves legacy files without readingWidth', async () => {
    assert.deepEqual(READING_WIDTH_OPTIONS, ['standard', 'wide', 'full'])

    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-reading-width-'))
    let server = null
    try {
      // Seed legacy v2 state file WITHOUT readingWidth field + legacy 0.45 bg opacity
      await writeFile(
        join(dir, STATE_FILENAME),
        JSON.stringify({
          version: 2,
          activeThemeId: 'nord',
          customPalette: null,
          background: {
            fileName: 'custom-bg-1122334455667788.png',
            mimeType: 'image/png',
            revision: '1122334455667788',
            opacity: 0.45,
            blurPx: 0,
            surfaceOpacity: 0.88,
          },
          motion: 'off',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      )

      const routes = new Map()
      const { store } = applyHost(
        {
          webServer: {
            register(route) {
              routes.set(route.path, route.handler)
              return () => {}
            },
          },
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
        },
        { dshHome: dir },
      )

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const base = `http://127.0.0.1:${server.address().port}`

      // Legacy file without readingWidth automatically falls back to 'standard'
      const initial = await (await fetch(`${base}${API_STATE_PATH}`)).json()
      assert.equal(initial.readingWidth, 'standard')
      assert.equal(initial.activeThemeId, 'nord')
      assert.equal(initial.motion, 'off')
      assert.equal(initial.background?.opacity, 0.45)

      // Reject invalid readingWidth values with 400
      for (const bad of ['ultra', '760px', 1040, true, '']) {
        const badRes = await fetch(`${base}${API_STATE_PATH}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ readingWidth: bad }),
        })
        assert.equal(badRes.status, 400, `expected 400 for invalid readingWidth=${JSON.stringify(bad)}`)
      }

      // Partial incremental PUT `{ readingWidth: 'wide' }` preserves activeThemeId, motion, and legacy 0.45 bg opacity
      const wideRes = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ readingWidth: 'wide' }),
      })
      assert.equal(wideRes.status, 200)
      const afterWide = await wideRes.json()
      assert.equal(afterWide.readingWidth, 'wide')
      assert.equal(afterWide.activeThemeId, 'nord')
      assert.equal(afterWide.motion, 'off')
      assert.equal(afterWide.background?.opacity, 0.45)

      // Subsequent theme PUT omitting readingWidth preserves persisted 'wide'
      const themeRes = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activeThemeId: 'light-default' }),
      })
      assert.equal(themeRes.status, 200)
      const afterTheme = await themeRes.json()
      assert.equal(afterTheme.activeThemeId, 'light-default')
      assert.equal(afterTheme.readingWidth, 'wide')

      // Partial PATCH to 'full' persists cleanly on disk
      const fullRes = await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ readingWidth: 'full' }),
      })
      assert.equal(fullRes.status, 200)
      assert.equal((await store.getState()).readingWidth, 'full')
    } finally {
      if (server) await new Promise((r) => server.close(r))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('normalizes, persists, broadcasts, applies html[data-reading-width], and validates wide-table & modal CSS contracts', () => {
    assert.equal(normalizeReadingWidth('standard'), 'standard')
    assert.equal(normalizeReadingWidth('wide'), 'wide')
    assert.equal(normalizeReadingWidth('full'), 'full')
    assert.equal(normalizeReadingWidth('bogus'), 'standard')
    assert.equal(normalizeReadingWidth(null), 'standard')

    const map = new Map()
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, String(v)),
    }
    const listeners = new Map()
    const fakeWin = {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) ?? []) fn(ev)
        return true
      },
    }

    assert.equal(readReadingWidthPreference(storage), 'standard')
    const seen = []
    const unsub = subscribeReadingWidthPreference((m) => seen.push(m), fakeWin, storage)
    assert.equal(writeReadingWidthPreference('wide', storage, fakeWin), 'wide')
    assert.equal(map.get(READING_WIDTH_STORAGE_KEY), 'wide')
    assert.deepEqual(seen, ['wide'])

    // Cross-tab storage event updates live
    for (const fn of listeners.get('storage') ?? []) {
      fn({ key: READING_WIDTH_STORAGE_KEY, newValue: 'full' })
    }
    assert.deepEqual(seen, ['wide', 'full'])
    unsub()
    assert.equal(listeners.get(READING_WIDTH_EVENT_NAME)?.size ?? 0, 0)
    assert.equal(listeners.get('storage')?.size ?? 0, 0)

    const doc = createMockDocument()
    applyReadingWidthToDocument(doc, 'wide')
    assert.equal(doc.documentElement.getAttribute('data-reading-width'), 'wide')
    applyReadingWidthToDocument(doc, 'full')
    assert.equal(doc.documentElement.getAttribute('data-reading-width'), 'full')
    applyReadingWidthToDocument(doc, 'standard')
    assert.equal(doc.documentElement.getAttribute('data-reading-width'), 'standard')

    // MINIMAL_SHELL_CSS wide-table & 3-tier reading width contracts
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-table-max-width: 1160px'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme][data-reading-width="wide"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-chat-content-width: 1040px !important'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-table-max-width: 1280px'))
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme][data-reading-width="full"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-chat-content-width: 100% !important'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-composer-side-clearance: 24px'))
    assert.ok(MINIMAL_SHELL_CSS.includes('overflow-wrap: anywhere'))
    assert.ok(MINIMAL_SHELL_CSS.includes('white-space: normal'))

    // TABLE_EXPAND_CSS borderless trigger, sticky thead, modal dimensions, & motion=off zero-animation contracts
    assert.equal(TABLE_EXPAND_WIRED_ATTR, 'data-dsh-table-expand-wired')
    assert.match(TABLE_EXPAND_CSS, /\.dsh-te-btn\s*\{[^}]*appearance:\s*none;[^}]*border:\s*0;[^}]*background:\s*transparent;/s)
    assert.ok(TABLE_EXPAND_CSS.includes('width: min(94vw, 1480px)'))
    assert.ok(TABLE_EXPAND_CSS.includes('max-height: 88vh'))
    assert.ok(TABLE_EXPAND_CSS.includes('position: sticky'))
    assert.ok(TABLE_EXPAND_CSS.includes('html[data-motion="off"] .dsh-te-modal'))

    // Bilingual copy verification
    assert.equal(OFFLINE_SKINS_MESSAGES.zh['readingWidth.standard'], '标准 (760px)')
    assert.equal(OFFLINE_SKINS_MESSAGES.zh['readingWidth.wide'], '宽屏 (1040px)')
    assert.equal(OFFLINE_SKINS_MESSAGES.zh['readingWidth.full'], '铺满')
    assert.equal(OFFLINE_SKINS_MESSAGES.zh['tableExpand.buttonTitle'], '放大查看全表')
    assert.equal(OFFLINE_SKINS_MESSAGES.en['tableExpand.buttonTitle'], 'Expand table')
  })

  it('validates readingWidthPx clamping (640..1600), invalid fallback to null, partial PUT isolation, and legacy JSON compatibility', async () => {
    assert.equal(READING_WIDTH_MIN_PX, 640)
    assert.equal(READING_WIDTH_MAX_PX, 1600)
    assert.equal(normalizeReadingWidthPx(920), 920)
    assert.equal(normalizeReadingWidthPx(919.6), 920)
    assert.equal(normalizeReadingWidthPx(400), 640)
    assert.equal(normalizeReadingWidthPx(2400), 1600)
    assert.equal(normalizeReadingWidthPx(null), null)
    assert.equal(normalizeReadingWidthPx(undefined), null)
    assert.equal(normalizeReadingWidthPx(Number.NaN), null)
    assert.equal(normalizeReadingWidthPx(Number.POSITIVE_INFINITY), null)
    assert.equal(normalizeReadingWidthPx(0), null)
    assert.equal(normalizeReadingWidthPx(-120), null)
    assert.equal(normalizeReadingWidthPx('920px'), null)
    assert.equal(normalizeReadingWidthPx(true), null)

    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-reading-width-px-'))
    let server = null
    try {
      // Seed legacy v2 state file WITHOUT readingWidthPx field
      await writeFile(
        join(dir, STATE_FILENAME),
        JSON.stringify({
          version: 2,
          activeThemeId: 'nord',
          customPalette: null,
          background: null,
          motion: 'off',
          readingWidth: 'wide',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      )

      const routes = new Map()
      const { store } = applyHost(
        {
          webServer: {
            register(route) {
              routes.set(route.path, route.handler)
              return () => {}
            },
          },
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
        },
        { dshHome: dir },
      )

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const base = `http://127.0.0.1:${server.address().port}`

      // Legacy file without readingWidthPx defaults readingWidthPx to null while preserving readingWidth='wide'
      const initial = await (await fetch(`${base}${API_STATE_PATH}`)).json()
      assert.equal(initial.readingWidth, 'wide')
      assert.equal(initial.readingWidthPx, null)

      // Partial PUT `{ readingWidthPx: 920.4 }` saves 920 and preserves readingWidth='wide', activeThemeId='nord', motion='off'
      const put920 = await (
        await fetch(`${base}${API_STATE_PATH}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ readingWidthPx: 920.4 }),
        })
      ).json()
      assert.equal(put920.readingWidthPx, 920)
      assert.equal(put920.readingWidth, 'wide')
      assert.equal(put920.activeThemeId, 'nord')
      assert.equal(put920.motion, 'off')

      // Clamping low & high bounds
      const putLow = await (
        await fetch(`${base}${API_STATE_PATH}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ readingWidthPx: 320 }),
        })
      ).json()
      assert.equal(putLow.readingWidthPx, 640)

      const putHigh = await (
        await fetch(`${base}${API_STATE_PATH}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ readingWidthPx: 2500 }),
        })
      ).json()
      assert.equal(putHigh.readingWidthPx, 1600)

      // Partial PUT `{ readingWidth: 'standard' }` omitting readingWidthPx preserves readingWidthPx=1600 (mutual non-overwrite)
      const putPresetOnly = await (
        await fetch(`${base}${API_STATE_PATH}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ readingWidth: 'standard' }),
        })
      ).json()
      assert.equal(putPresetOnly.readingWidth, 'standard')
      assert.equal(putPresetOnly.readingWidthPx, 1600)

      // Theme & motion PUTs preserve both readingWidth and readingWidthPx
      const putTheme = await (
        await fetch(`${base}${API_STATE_PATH}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ activeThemeId: 'light-default' }),
        })
      ).json()
      assert.equal(putTheme.activeThemeId, 'light-default')
      assert.equal(putTheme.readingWidth, 'standard')
      assert.equal(putTheme.readingWidthPx, 1600)

      // Invalid readingWidthPx values safely fall back to null
      for (const invalidPx of ['920px', true, 0, -50, {}]) {
        const res = await fetch(`${base}${API_STATE_PATH}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ readingWidthPx: invalidPx }),
        })
        assert.equal(res.status, 200)
        const json = await res.json()
        assert.equal(json.readingWidthPx, null, `expected fallback null for readingWidthPx=${JSON.stringify(invalidPx)}`)
      }

      // Combined preset + explicit null clears readingWidthPx on disk
      await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ readingWidth: 'standard', readingWidthPx: 980 }),
      })
      assert.equal((await store.getState()).readingWidthPx, 980)

      await fetch(`${base}${API_STATE_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ readingWidth: 'wide', readingWidthPx: null }),
      })
      const finalState = await store.getState()
      assert.equal(finalState.readingWidth, 'wide')
      assert.equal(finalState.readingWidthPx, null)
    } finally {
      if (server) await new Promise((r) => server.close(r))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('syncs readingWidthPx state/events/CSS custom var and computes rail geometry & drag snapping accurately', () => {
    const map = new Map()
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, String(v)),
    }
    const listeners = new Map()
    const fakeWin = {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) ?? []) fn(ev)
        return true
      },
    }

    assert.deepEqual(readReadingWidthState(storage), { readingWidth: 'standard', readingWidthPx: null })
    const seen = []
    const unsub = subscribeReadingWidthState((st) => seen.push(st), fakeWin, storage)

    const written = writeReadingWidthState({ readingWidth: 'standard', readingWidthPx: 920 }, storage, fakeWin)
    assert.deepEqual(written, { readingWidth: 'standard', readingWidthPx: 920 })
    assert.equal(map.get(READING_WIDTH_PX_STORAGE_KEY), '920')
    assert.equal(readReadingWidthPxPreference(storage), 920)
    assert.deepEqual(seen, [{ readingWidth: 'standard', readingWidthPx: 920 }])

    // Cross-tab storage event for readingWidthPx updates cleanly
    for (const fn of listeners.get('storage') ?? []) {
      fn({ key: READING_WIDTH_PX_STORAGE_KEY, newValue: '1120' })
    }
    assert.deepEqual(seen.at(-1), { readingWidth: 'standard', readingWidthPx: 1120 })

    // Clearing back to preset emits readingWidthPx: null
    writeReadingWidthState({ readingWidth: 'wide', readingWidthPx: null }, storage, fakeWin)
    assert.equal(map.get(READING_WIDTH_PX_STORAGE_KEY), '')
    assert.equal(readReadingWidthPxPreference(storage), null)
    assert.deepEqual(seen.at(-1), { readingWidth: 'wide', readingWidthPx: null })

    unsub()
    assert.equal(listeners.get(READING_WIDTH_STATE_EVENT_NAME)?.size ?? 0, 0)

    // Document application sets/removes --dsh-reading-axis-px and data-reading-width-custom
    const styleProps = new Map()
    const doc = createMockDocument()
    doc.documentElement.style = {
      setProperty: (k, v) => styleProps.set(k, v),
      removeProperty: (k) => {
        styleProps.delete(k)
        return ''
      },
    }
    applyReadingWidthToDocument(doc, 'standard', 920)
    assert.equal(doc.documentElement.getAttribute('data-reading-width'), 'standard')
    assert.equal(doc.documentElement.getAttribute('data-reading-width-custom'), 'true')
    assert.equal(styleProps.get(READING_WIDTH_AXIS_CSS_VAR), '920px')

    applyReadingWidthToDocument(doc, 'wide', null)
    assert.equal(doc.documentElement.getAttribute('data-reading-width'), 'wide')
    assert.equal(doc.documentElement.getAttribute('data-reading-width-custom'), null)
    assert.equal(styleProps.has(READING_WIDTH_AXIS_CSS_VAR), false)

    // Drag resolution: normal custom, ±8px snap to 760/1040, clamping, and full-width snap
    assert.deepEqual(resolveDraggedReadingWidth(920, 1200), { isFull: false, displayPx: 920, snappedPreset: null })
    assert.deepEqual(resolveDraggedReadingWidth(766, 1200), { isFull: false, displayPx: 760, snappedPreset: 'standard' })
    assert.deepEqual(resolveDraggedReadingWidth(1035, 1200), { isFull: false, displayPx: 1040, snappedPreset: 'wide' })
    assert.deepEqual(resolveDraggedReadingWidth(500, 1200), { isFull: false, displayPx: 640, snappedPreset: null })
    assert.deepEqual(resolveDraggedReadingWidth(1140, 1200), { isFull: true, displayPx: null, snappedPreset: 'full' })
    assert.deepEqual(resolveDraggedReadingWidth(1640, 2000), { isFull: true, displayPx: null, snappedPreset: 'full' })
    assert.deepEqual(resolveDraggedReadingWidth(1600, 2000), { isFull: false, displayPx: 1600, snappedPreset: null })

    // Geometry: visible with ample margin, hidden when sideMargin < 44px or in full mode or blocked
    const wideGeom = computeReadingWidthRailGeometry({
      containerWidth: 1200,
      state: { readingWidth: 'standard', readingWidthPx: null },
      dragging: false,
    })
    assert.equal(wideGeom.hidden, false)
    assert.equal(wideGeom.sideMargin, 220)
    assert.ok(wideGeom.rightRailX > 980 && wideGeom.rightRailX + 16 <= 1200 - 20)
    assert.ok(wideGeom.leftRailX >= 12 && wideGeom.leftRailX + 16 < 220)

    const narrowGeom = computeReadingWidthRailGeometry({
      containerWidth: 820,
      state: { readingWidth: 'standard', readingWidthPx: null },
      dragging: false,
    })
    assert.equal(narrowGeom.hidden, true, 'Must auto-hide rails when side margin < 44px per side')

    const fullGeom = computeReadingWidthRailGeometry({
      containerWidth: 1200,
      state: { readingWidth: 'full', readingWidthPx: null },
      dragging: false,
    })
    assert.equal(fullGeom.hidden, true, 'Full mode leaves < 44px side clearance so rails stay hidden')

    const modalBlockedGeom = computeReadingWidthRailGeometry({
      containerWidth: 1200,
      state: { readingWidth: 'standard', readingWidthPx: null },
      dragging: false,
      blockedByContext: true,
    })
    assert.equal(modalBlockedGeom.hidden, true)

    // CSS contracts for custom axis + Kettu rail
    assert.ok(MINIMAL_SHELL_CSS.includes('html[data-dsh-theme][data-reading-width-custom="true"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('--dsh-reading-axis-px'))
    assert.ok(MINIMAL_SHELL_CSS.includes('max(1160px, var(--dsh-reading-axis-px, 760px))'))
    assert.equal(READING_WIDTH_RAIL_STYLE_ID, 'dsh-sora-reading-width-rail-css')
    assert.equal(READING_WIDTH_RAIL_WIRED_ATTR, 'data-dsh-reading-rail-wired')
    assert.ok(READING_WIDTH_RAIL_CSS.includes('opacity: 0;'))
    assert.ok(READING_WIDTH_RAIL_CSS.includes('cursor: col-resize;'))
    assert.ok(READING_WIDTH_RAIL_CSS.includes('width: 4px;'))
    assert.ok(READING_WIDTH_RAIL_CSS.includes('height: 36px;'))
    assert.ok(READING_WIDTH_RAIL_CSS.includes('html[data-motion="off"] .dsh-rwr-rail'))
    assert.ok(READING_WIDTH_RAIL_CSS.includes('will-change: transform;'))
    assert.ok(READING_WIDTH_RAIL_CSS.includes('contain: layout style paint;'))
    assert.ok(
      !READING_WIDTH_RAIL_CSS.includes('html[data-reading-width-dragging="true"] *'),
      'Drag CSS must never use a root universal (*) selector that triggers full-tree style invalidation',
    )
    assert.equal(formatReadingWidthDragBadge('zh', { isFull: false, displayPx: 920, snappedPreset: null }), '920px')
    assert.equal(formatReadingWidthDragBadge('zh', { isFull: false, displayPx: 760, snappedPreset: 'standard' }), '标准 760px')
    assert.equal(formatReadingWidthDragBadge('zh', { isFull: false, displayPx: 1040, snappedPreset: 'wide' }), '宽屏 1040px')
    assert.equal(formatReadingWidthDragBadge('zh', { isFull: true, displayPx: null, snappedPreset: 'full' }), '铺满')
    assert.equal(formatReadingWidthDragBadge('en', { isFull: false, displayPx: 760, snappedPreset: 'standard' }), 'Standard 760px')
    assert.equal(formatReadingWidthDragBadge('en', { isFull: false, displayPx: 1040, snappedPreset: 'wide' }), 'Wide 1040px')
    assert.equal(formatReadingWidthDragBadge('en', { isFull: true, displayPx: null, snappedPreset: 'full' }), 'Full')
    assert.equal(OFFLINE_SKINS_MESSAGES.zh['readingWidth.resetDefault'], '复位默认')
    assert.equal(OFFLINE_SKINS_MESSAGES.en['readingWidth.resetDefault'], 'Reset default')
  })
})

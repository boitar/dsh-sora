/**
 * Pure OKLab / OKLCH color math, HSL conversion, WCAG 2.1 contrast calculation,
 * flagship hand-tuned & 4-color OKLab semantic token derivation (with OLED
 * pure-black floor protection), and 5 polarity-adaptive quick accents.
 *
 * Shared cleanly between Host (`src/index.ts`) and Client (`src/client/index.ts`).
 *
 * @module @dsh-sora/dsh-offline-skins/color-engine
 */

export type ThemeAppearance = 'light' | 'dark'
export type MotionPreference = 'standard' | 'off'
export type ReadingWidthPreference = 'standard' | 'wide' | 'full'

export const READING_WIDTH_MIN_PX = 640
export const READING_WIDTH_MAX_PX = 1600
export const READING_WIDTH_PRESET_PX = {
  standard: 760,
  wide: 1040,
} as const

/**
 * Normalize an optional dragged conversation reading width in CSS pixels.
 * Valid positive finite numbers are rounded to an integer and clamped strictly
 * into `[640, 1600]`. Non-numbers, `NaN`, `Infinity`, non-positive numbers,
 * `null`, and `undefined` safely fall back to `null`.
 */
export function normalizeReadingWidthPx(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null
  }
  const rounded = Math.round(raw)
  return Math.min(READING_WIDTH_MAX_PX, Math.max(READING_WIDTH_MIN_PX, rounded))
}

export interface CorePalette {
  readonly appearance: ThemeAppearance
  readonly bg: string
  readonly bgElevated: string
  readonly fg: string
  readonly accent: string
}

export interface DerivedPaletteTokens extends CorePalette {
  /** Alias for `bgElevated` (sidebar & chrome surface). */
  readonly side: string
  /** Elevated card / composer surface (also exposed as legacy `surface`). */
  readonly raised: string
  /** Sunken / code-block / inset surface (also exposed as legacy `codeBg`). */
  readonly sunken: string
  readonly hover: string
  readonly active: string
  /** Subtle 1px divider line (also exposed as legacy `border`). */
  readonly line: string
  /** Stronger 1px interactive border (e.g. composer resting border). */
  readonly line2: string
  /** Solid pre-mixed sidebar divider hairline (VDI-safe replacement for alpha borders). */
  readonly sideHair: string
  /** Solid pre-mixed subtle capsule fill on sidebar surface. */
  readonly pillBg: string
  /** Solid pre-mixed subtle chip fill on sidebar surface. */
  readonly chipBg: string
  /** Solid segmented-control track surface (Kettu neutral track). */
  readonly segTrack: string
  /** Solid segmented-control active thumb surface (Kettu neutral thumb). */
  readonly segThumb: string
  /** Secondary text with >= 4.5:1 contrast vs both `bg` and `side` (also exposed as legacy `fgMuted`). */
  readonly fg2: string
  /** Tertiary text with >= 3.0:1 contrast vs both `bg` and `side`. */
  readonly fg3: string
  readonly accentFg: string
  readonly accentSoft: string
  /** Accent text guaranteed >= 4.5:1 against `bg`. */
  readonly accentText: string
  readonly ok: string
  readonly okSoft: string
  readonly warn: string
  readonly warnSoft: string
  readonly danger: string
  readonly dangerSoft: string
  readonly diffAdd: string
  readonly diffDel: string

  // Legacy v0.2 aliases kept in sync for backward compatibility
  readonly surface: string
  readonly fgMuted: string
  readonly border: string
  readonly codeBg: string
}

export interface HandTunedPaletteOverrides {
  readonly raised?: string
  readonly sunken?: string
  readonly hover?: string
  readonly active?: string
  readonly line?: string
  readonly line2?: string
  readonly sideHair?: string
  readonly pillBg?: string
  readonly chipBg?: string
  readonly segTrack?: string
  readonly segThumb?: string
  readonly fg2?: string
  readonly fg3?: string
  readonly accentFg?: string
  readonly accentSoft?: string
  readonly accentText?: string
  readonly ok?: string
  readonly warn?: string
  readonly danger?: string
}

export interface QuickAccentPreset {
  readonly id: 'ink-blue' | 'cyan' | 'pine' | 'amber' | 'violet'
  readonly name: string
  readonly nameZh: string
  readonly lightHex: string
}

export interface RgbColor {
  readonly r: number
  readonly g: number
  readonly b: number
}

export interface HslColor {
  readonly h: number // 0..360
  readonly s: number // 0..100
  readonly l: number // 0..100
}

export interface OklabColor {
  readonly L: number
  readonly a: number
  readonly b: number
}

export interface OklchColor {
  readonly L: number
  readonly C: number
  readonly H: number // radians
}

export const LIGHT_STATE_COLORS = {
  ok: '#2f7d4f',
  warn: '#9a5b07',
  danger: '#c0392f',
} as const

export const DARK_STATE_COLORS = {
  ok: '#6fca93',
  warn: '#e6b05a',
  danger: '#f07a72',
} as const

export const OLED_FLOOR_TOKENS = {
  raised: '#111113',
  sunken: '#070708',
  line: '#232327',
  line2: '#323238',
  hover: '#18181b',
  active: '#222226',
  sideHair: '#1c1c20',
  segTrack: '#18181b',
  segThumb: '#26262b',
} as const

export const QUICK_ACCENT_PRESETS: readonly QuickAccentPreset[] = [
  { id: 'ink-blue', name: 'Ink Blue', nameZh: '墨蓝', lightHex: '#2f5bd8' },
  { id: 'cyan', name: 'Cyan', nameZh: '青', lightHex: '#0e7c86' },
  { id: 'pine', name: 'Pine Green', nameZh: '松绿', lightHex: '#2f7d4f' },
  { id: 'amber', name: 'Amber', nameZh: '琥珀', lightHex: '#9a5b07' },
  { id: 'violet', name: 'Violet', nameZh: '紫', lightHex: '#6d48d8' },
] as const

const HEX_6_RE = /^#([0-9a-fA-F]{6})$/
const HEX_3_RE = /^#([0-9a-fA-F]{3})$/

export function isValidHex(value: unknown): value is string {
  return typeof value === 'string' && (HEX_6_RE.test(value.trim()) || HEX_3_RE.test(value.trim()))
}

export function normalizeHex(value: string): string | null {
  const trimmed = value.trim()
  const m6 = HEX_6_RE.exec(trimmed)
  if (m6) return `#${m6[1].toLowerCase()}`
  const m3 = HEX_3_RE.exec(trimmed)
  if (m3) {
    const [a, b, c] = m3[1].toLowerCase().split('')
    return `#${a}${a}${b}${b}${c}${c}`
  }
  return null
}

export function parseHex(hex: string): RgbColor {
  const norm = normalizeHex(hex)
  if (!norm) {
    throw new Error(`Invalid hex color: ${hex}`)
  }
  return {
    r: Number.parseInt(norm.slice(1, 3), 16),
    g: Number.parseInt(norm.slice(3, 5), 16),
    b: Number.parseInt(norm.slice(5, 7), 16),
  }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)))
}

export function formatHex(rgb: RgbColor): string {
  const toHex = (n: number) => clampByte(n).toString(16).padStart(2, '0')
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`
}

function srgbChannelToLinear(c255: number): number {
  const c = clamp01(c255 / 255)
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearChannelToSrgb(lin: number): number {
  const c = clamp01(lin)
  const srgb = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
  return clampByte(srgb * 255)
}

/** WCAG 2.1 relative luminance in [0, 1]. */
export function relativeLuminance(hex: string): number {
  const { r, g, b } = parseHex(hex)
  const R = srgbChannelToLinear(r)
  const G = srgbChannelToLinear(g)
  const B = srgbChannelToLinear(b)
  return 0.2126 * R + 0.7152 * G + 0.0722 * B
}

/** WCAG 2.1 contrast ratio in [1, 21]. */
export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA)
  const l2 = relativeLuminance(hexB)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function rgbToOklab(rgb: RgbColor): OklabColor {
  const r = srgbChannelToLinear(rgb.r)
  const g = srgbChannelToLinear(rgb.g)
  const b = srgbChannelToLinear(rgb.b)

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b

  const l_ = Math.cbrt(Math.max(0, l))
  const m_ = Math.cbrt(Math.max(0, m))
  const s_ = Math.cbrt(Math.max(0, s))

  return {
    L: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  }
}

function oklabToLinearRgb(lab: OklabColor): readonly [number, number, number] {
  const l_ = lab.L + 0.3963377774 * lab.a + 0.2158037573 * lab.b
  const m_ = lab.L - 0.1055613458 * lab.a - 0.0638541728 * lab.b
  const s_ = lab.L - 0.0894841775 * lab.a - 1.291485548 * lab.b

  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_

  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const b = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  return [r, g, b] as const
}

function oklabToRgb(lab: OklabColor): RgbColor {
  const [r, g, b] = oklabToLinearRgb(lab)
  return {
    r: linearChannelToSrgb(r),
    g: linearChannelToSrgb(g),
    b: linearChannelToSrgb(b),
  }
}

export function hexToOklch(hex: string): OklchColor {
  const lab = rgbToOklab(parseHex(hex))
  return {
    L: lab.L,
    C: Math.hypot(lab.a, lab.b),
    H: Math.atan2(lab.b, lab.a),
  }
}

/**
 * Convert OKLCH to sRGB hex with chroma gamut mapping so hue & target lightness
 * remain perceptually faithful inside the sRGB cube.
 */
export function oklchToHex(lch: OklchColor): string {
  const L = clamp01(lch.L)
  const cosH = Math.cos(lch.H)
  const sinH = Math.sin(lch.H)
  const inGamut = (c: number): boolean => {
    const [r, g, b] = oklabToLinearRgb({ L, a: c * cosH, b: c * sinH })
    return r >= -1e-6 && r <= 1 + 1e-6 && g >= -1e-6 && g <= 1 + 1e-6 && b >= -1e-6 && b <= 1 + 1e-6
  }

  let C = Math.max(0, lch.C)
  if (!inGamut(C)) {
    let lo = 0
    let hi = C
    for (let i = 0; i < 24; i += 1) {
      const mid = (lo + hi) / 2
      if (inGamut(mid)) lo = mid
      else hi = mid
    }
    C = lo
  }
  return formatHex(oklabToRgb({ L, a: C * cosH, b: C * sinH }))
}

/**
 * Perceptually uniform OKLab interpolation between `hexA` (t=0) and `hexB` (t=1).
 */
export function mixOklab(hexA: string, hexB: string, t: number): string {
  const ratio = clamp01(t)
  const labA = rgbToOklab(parseHex(hexA))
  const labB = rgbToOklab(parseHex(hexB))
  return formatHex(
    oklabToRgb({
      L: labA.L + (labB.L - labA.L) * ratio,
      a: labA.a + (labB.a - labA.a) * ratio,
      b: labA.b + (labB.b - labA.b) * ratio,
    }),
  )
}

export function hexToHsl(hex: string): HslColor {
  const { r: r255, g: g255, b: b255 } = parseHex(hex)
  const r = r255 / 255
  const g = g255 / 255
  const b = b255 / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) {
    return { h: 0, s: 0, l: Math.round(l * 100) }
  }
  const s = d / (1 - Math.abs(2 * l - 1))
  let h = 0
  if (max === r) h = ((g - b) / d) % 6
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  h *= 60
  if (h < 0) h += 360
  return {
    h: Math.round(h) % 360,
    s: Math.round(s * 100),
    l: Math.round(l * 100),
  }
}

export function hslToHex(hsl: HslColor): string {
  const h = ((hsl.h % 360) + 360) % 360
  const s = clamp01(hsl.s / 100)
  const l = clamp01(hsl.l / 100)
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (h < 60) {
    r = c
    g = x
  } else if (h < 120) {
    r = x
    g = c
  } else if (h < 180) {
    g = c
    b = x
  } else if (h < 240) {
    g = x
    b = c
  } else if (h < 300) {
    r = x
    b = c
  } else {
    r = c
    b = x
  }
  return formatHex({
    r: (r + m) * 255,
    g: (g + m) * 255,
    b: (b + m) * 255,
  })
}

export function pickAccentFg(accentHex: string): '#ffffff' | '#111111' {
  const whiteContrast = contrastRatio('#ffffff', accentHex)
  const darkContrast = contrastRatio('#111111', accentHex)
  return whiteContrast >= darkContrast ? '#ffffff' : '#111111'
}

/**
 * Enforce a per-channel minimum luminance floor for near-pure-black / OLED bases.
 */
function applyRgbFloor(candidateHex: string, floorHex: string): string {
  const c = parseHex(candidateHex)
  const f = parseHex(floorHex)
  if (c.r >= f.r && c.g >= f.g && c.b >= f.b) {
    return candidateHex
  }
  return formatHex({
    r: Math.max(c.r, f.r),
    g: Math.max(c.g, f.g),
    b: Math.max(c.b, f.b),
  })
}

export interface PaletteContrastFailure {
  readonly id: 'fgBg' | 'fg2Bg' | 'accentFg' | 'accentBg'
  readonly ratio: number
  readonly minRatio: 3 | 4.5
}

export type PaletteContrastValidationResult =
  | { readonly ok: true; readonly failures: readonly [] }
  | {
      readonly ok: false
      readonly failures: readonly PaletteContrastFailure[]
      readonly error: string
    }

/**
 * Validate the 4 hard WCAG readability gates on final quantized hex tokens:
 * - Primary text (`fg` / `bg`) >= 4.5:1
 * - Secondary text (`fg2` / `bg`) >= 4.5:1
 * - Accent button label (`accentFg` / `accent`) >= 4.5:1
 * - Accent interactive control (`accent` / `bg`) >= 3.0:1
 */
export function validatePaletteContrast(tokens: DerivedPaletteTokens): PaletteContrastValidationResult {
  const checks: ReadonlyArray<readonly [PaletteContrastFailure['id'], number, 3 | 4.5, string]> = [
    ['fgBg', contrastRatio(tokens.fg, tokens.bg), 4.5, 'Primary text contrast (fg/bg) must be >= 4.5:1'],
    ['fg2Bg', contrastRatio(tokens.fg2, tokens.bg), 4.5, 'Secondary text contrast (fg2/bg) must be >= 4.5:1'],
    ['accentFg', contrastRatio(tokens.accentFg, tokens.accent), 4.5, 'Accent label contrast (accentFg/accent) must be >= 4.5:1'],
    ['accentBg', contrastRatio(tokens.accent, tokens.bg), 3, 'Accent visibility contrast (accent/bg) must be >= 3.0:1'],
  ]
  const failures: PaletteContrastFailure[] = []
  const reasons: string[] = []
  for (const [id, ratio, minRatio, label] of checks) {
    if (ratio < minRatio) {
      failures.push({ id, ratio, minRatio })
      reasons.push(`${label} (got ${ratio.toFixed(2)}:1)`)
    }
  }
  if (failures.length === 0) {
    return { ok: true, failures: [] }
  }
  return {
    ok: false,
    failures,
    error: `Palette fails WCAG contrast baseline: ${reasons.join('; ')}`,
  }
}

export function isPaletteReadable(palette: CorePalette): boolean {
  return validatePaletteContrast(derivePaletteTokens(palette)).ok
}

/**
 * Resolve one of the 5 quick accents for a given theme polarity & background:
 * - On dark bases, starts at OKLCH `L = 0.76` and searches upward first, then
 *   searches downward across the safe lightness range if the upper bound cannot
 *   satisfy both `accent / bg >= 3.0` and `accentFg / accent >= 4.5` (e.g. bright
 *   mid-gray custom bases like `#999999`).
 * - On light bases, keeps the hand-picked accent when valid, otherwise searches
 *   downward then upward.
 * - Guarantees the returned hex strictly passes both contrast thresholds.
 */
export function resolveQuickAccent(
  baseLightHex: string,
  appearance: ThemeAppearance,
  bgHex?: string,
): string {
  const norm = normalizeHex(baseLightHex) ?? '#2f5bd8'
  const bg = bgHex
    ? (normalizeHex(bgHex) ?? (appearance === 'dark' ? '#161618' : '#fbfbf9'))
    : (appearance === 'dark' ? '#161618' : '#fbfbf9')
  const passes = (hex: string): boolean =>
    contrastRatio(hex, bg) >= 3.0 && contrastRatio(pickAccentFg(hex), hex) >= 4.5

  const lch = hexToOklch(norm)

  const searchRange = (startL: number, endL: number, step: number, chroma: number): string | null => {
    const dir = endL >= startL ? 1 : -1
    const absStep = Math.abs(step)
    const maxSteps = Math.ceil(Math.abs(endL - startL) / absStep) + 1
    for (let i = 0; i <= maxSteps; i += 1) {
      const rawL = startL + dir * i * absStep
      const L = dir > 0 ? Math.min(endL, rawL) : Math.max(endL, rawL)
      const candidate = oklchToHex({ L, C: chroma, H: lch.H })
      if (passes(candidate)) {
        return candidate
      }
      if ((dir > 0 && L >= endL) || (dir < 0 && L <= endL)) break
    }
    return null
  }

  if (appearance === 'light') {
    if (passes(norm)) return norm
    for (const scale of [1, 0.75, 0.5, 0.25, 0]) {
      const c = lch.C * scale
      const hitDown = searchRange(Math.min(lch.L, 0.7), 0.08, 0.01, c)
      if (hitDown) return hitDown
      const hitUp = searchRange(Math.max(lch.L, 0.72), 0.98, 0.01, c)
      if (hitUp) return hitUp
    }
  } else {
    for (const scale of [1, 0.75, 0.5, 0.25, 0]) {
      const c = lch.C * scale
      const hitUp = searchRange(0.76, 0.98, 0.01, c)
      if (hitUp) return hitUp
      const hitDown = searchRange(0.74, 0.08, 0.01, c)
      if (hitDown) return hitDown
    }
  }

  // Mathematical fallback: either #ffffff or #111111 always achieves >= 4.58:1 against any bg
  // and >= 18.88:1 against its opposite accentFg.
  const whiteRatio = contrastRatio('#ffffff', bg)
  const darkRatio = contrastRatio('#111111', bg)
  const fallback = whiteRatio >= darkRatio ? '#ffffff' : '#111111'
  if (passes(fallback)) return fallback
  return whiteRatio >= darkRatio ? '#ffffff' : '#000000'
}

/**
 * Derive all semantic palette tokens from 4 core colors + appearance using OKLab,
 * with OLED pure-black floor protection (`relativeLuminance(bg) < 0.005`) and
 * optional hand-tuned token overrides (used by the 2 flagship palettes).
 */
export function derivePaletteTokens(
  core: CorePalette,
  overrides?: HandTunedPaletteOverrides,
): DerivedPaletteTokens {
  const bg = normalizeHex(core.bg) ?? '#161618'
  const side = normalizeHex(core.bgElevated) ?? '#111113'
  const fg = normalizeHex(core.fg) ?? '#ececee'
  const accent = normalizeHex(core.accent) ?? '#8aa6ff'
  const isLight = core.appearance === 'light'
  const isNearPureBlack = !isLight && relativeLuminance(bg) < 0.005

  let raised = overrides?.raised ? (normalizeHex(overrides.raised) ?? overrides.raised) : (
    isLight ? mixOklab(bg, '#ffffff', 0.72) : mixOklab(bg, fg, 0.05)
  )
  let sunken = overrides?.sunken ? (normalizeHex(overrides.sunken) ?? overrides.sunken) : (
    isLight ? mixOklab(bg, fg, 0.03) : mixOklab(bg, '#000000', 0.25)
  )
  let hover = overrides?.hover ? (normalizeHex(overrides.hover) ?? overrides.hover) : (
    mixOklab(side, fg, isLight ? 0.05 : 0.065)
  )
  let active = overrides?.active ? (normalizeHex(overrides.active) ?? overrides.active) : (
    mixOklab(side, fg, isLight ? 0.085 : 0.11)
  )
  let line = overrides?.line ? (normalizeHex(overrides.line) ?? overrides.line) : (
    mixOklab(bg, fg, isLight ? 0.105 : 0.12)
  )
  let line2 = overrides?.line2 ? (normalizeHex(overrides.line2) ?? overrides.line2) : (
    mixOklab(bg, fg, isLight ? 0.18 : 0.19)
  )
  let sideHair = overrides?.sideHair ? (normalizeHex(overrides.sideHair) ?? overrides.sideHair) : (
    mixOklab(side, fg, 0.085)
  )
  let pillBg = overrides?.pillBg ? (normalizeHex(overrides.pillBg) ?? overrides.pillBg) : (
    mixOklab(side, fg, 0.035)
  )
  let chipBg = overrides?.chipBg ? (normalizeHex(overrides.chipBg) ?? overrides.chipBg) : (
    mixOklab(side, fg, 0.045)
  )
  let segTrack = overrides?.segTrack ? (normalizeHex(overrides.segTrack) ?? overrides.segTrack) : (
    isLight ? mixOklab(bg, fg, 0.06) : mixOklab(bg, fg, 0.065)
  )
  let segThumb = overrides?.segThumb ? (normalizeHex(overrides.segThumb) ?? overrides.segThumb) : (
    isLight ? raised : mixOklab(raised, fg, 0.09)
  )

  if (isNearPureBlack && !overrides) {
    raised = applyRgbFloor(raised, OLED_FLOOR_TOKENS.raised)
    sunken = applyRgbFloor(sunken, OLED_FLOOR_TOKENS.sunken)
    line = applyRgbFloor(line, OLED_FLOOR_TOKENS.line)
    line2 = applyRgbFloor(line2, OLED_FLOOR_TOKENS.line2)
    hover = applyRgbFloor(hover, OLED_FLOOR_TOKENS.hover)
    active = applyRgbFloor(active, OLED_FLOOR_TOKENS.active)
    sideHair = applyRgbFloor(sideHair, OLED_FLOOR_TOKENS.sideHair)
    segTrack = applyRgbFloor(segTrack, OLED_FLOOR_TOKENS.segTrack)
    segThumb = applyRgbFloor(segThumb, OLED_FLOOR_TOKENS.segThumb)
  }

  let fg2: string
  if (overrides?.fg2) {
    fg2 = normalizeHex(overrides.fg2) ?? overrides.fg2
  } else {
    let t2 = 0.36
    fg2 = mixOklab(fg, bg, t2)
    while (Math.min(contrastRatio(fg2, bg), contrastRatio(fg2, side)) < 4.5 && t2 > 0) {
      t2 = Math.max(0, Number((t2 - 0.02).toFixed(4)))
      fg2 = t2 === 0 ? fg : mixOklab(fg, bg, t2)
    }
  }

  let fg3: string
  if (overrides?.fg3) {
    fg3 = normalizeHex(overrides.fg3) ?? overrides.fg3
  } else {
    let t3 = 0.55
    fg3 = mixOklab(fg, bg, t3)
    while (Math.min(contrastRatio(fg3, bg), contrastRatio(fg3, side)) < 3.0 && t3 > 0) {
      t3 = Math.max(0, Number((t3 - 0.02).toFixed(4)))
      fg3 = t3 === 0 ? fg : mixOklab(fg, bg, t3)
    }
  }

  const accentSoft = overrides?.accentSoft
    ? (normalizeHex(overrides.accentSoft) ?? overrides.accentSoft)
    : mixOklab(bg, accent, isLight ? 0.1 : 0.17)

  let accentText: string
  if (overrides?.accentText) {
    accentText = normalizeHex(overrides.accentText) ?? overrides.accentText
  } else {
    let ta = 0
    accentText = accent
    while (contrastRatio(accentText, bg) < 4.5 && ta < 1) {
      ta = Math.min(1, Number((ta + 0.04).toFixed(4)))
      accentText = ta === 1 ? fg : mixOklab(accent, fg, ta)
    }
  }

  const accentFg = overrides?.accentFg
    ? (normalizeHex(overrides.accentFg) ?? overrides.accentFg)
    : pickAccentFg(accent)

  const stateBase = isLight ? LIGHT_STATE_COLORS : DARK_STATE_COLORS
  const ok = overrides?.ok ? (normalizeHex(overrides.ok) ?? stateBase.ok) : stateBase.ok
  const warn = overrides?.warn ? (normalizeHex(overrides.warn) ?? stateBase.warn) : stateBase.warn
  const danger = overrides?.danger ? (normalizeHex(overrides.danger) ?? stateBase.danger) : stateBase.danger

  const softMix = isLight ? 0.11 : 0.16
  const okSoft = mixOklab(bg, ok, softMix)
  const warnSoft = mixOklab(bg, warn, softMix)
  const dangerSoft = mixOklab(bg, danger, softMix)

  const diffAdd = mixOklab(sunken, ok, 0.125)
  const diffDel = mixOklab(sunken, danger, 0.115)

  return {
    appearance: core.appearance,
    bg,
    bgElevated: side,
    side,
    fg,
    accent,
    raised,
    sunken,
    hover,
    active,
    line,
    line2,
    sideHair,
    pillBg,
    chipBg,
    segTrack,
    segThumb,
    fg2,
    fg3,
    accentFg,
    accentSoft,
    accentText,
    ok,
    okSoft,
    warn,
    warnSoft,
    danger,
    dangerSoft,
    diffAdd,
    diffDel,
    // Legacy aliases
    surface: raised,
    fgMuted: fg2,
    border: line,
    codeBg: sunken,
  }
}

export function wcagGrade(ratio: number, minAa: 3 | 4.5 = 4.5): 'AAA' | 'AA' | 'LOW' {
  if (minAa === 3) {
    if (ratio >= 4.5) return 'AAA'
    if (ratio >= 3) return 'AA'
    return 'LOW'
  }
  if (ratio >= 7) return 'AAA'
  if (ratio >= 4.5) return 'AA'
  return 'LOW'
}

export function validateCorePalette(
  raw: unknown,
): { ok: true; palette: CorePalette } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Palette must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  const appearance: ThemeAppearance =
    obj.appearance === 'light' || obj.appearance === 'dark' ? obj.appearance : 'dark'
  if (obj.appearance !== undefined && obj.appearance !== 'light' && obj.appearance !== 'dark') {
    return { ok: false, error: 'appearance must be "light" or "dark"' }
  }
  const bg = typeof obj.bg === 'string' ? normalizeHex(obj.bg) : null
  const bgElevated = typeof obj.bgElevated === 'string' ? normalizeHex(obj.bgElevated) : null
  const fg = typeof obj.fg === 'string' ? normalizeHex(obj.fg) : null
  const accent = typeof obj.accent === 'string' ? normalizeHex(obj.accent) : null
  if (!bg) return { ok: false, error: 'Invalid hex color for bg' }
  if (!bgElevated) return { ok: false, error: 'Invalid hex color for bgElevated' }
  if (!fg) return { ok: false, error: 'Invalid hex color for fg' }
  if (!accent) return { ok: false, error: 'Invalid hex color for accent' }

  const inferredAppearance: ThemeAppearance =
    obj.appearance === 'light' || obj.appearance === 'dark'
      ? appearance
      : relativeLuminance(bg) > 0.35
        ? 'light'
        : 'dark'

  return {
    ok: true,
    palette: {
      appearance: inferredAppearance,
      bg,
      bgElevated,
      fg,
      accent,
    },
  }
}

/**
 * Pure OKLab color math, HSL conversion, WCAG 2.1 contrast calculation,
 * and 9-token palette derivation (with OLED pure-black floor protection).
 *
 * Shared cleanly between Host (`src/index.ts`) and Client (`src/client/index.ts`).
 *
 * @module @dsh-sora/dsh-offline-skins/color-engine
 */

export type ThemeAppearance = 'light' | 'dark'

export interface CorePalette {
  readonly appearance: ThemeAppearance
  readonly bg: string
  readonly bgElevated: string
  readonly fg: string
  readonly accent: string
}

export interface DerivedPaletteTokens extends CorePalette {
  readonly surface: string
  readonly fgMuted: string
  readonly border: string
  readonly codeBg: string
  readonly accentFg: string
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

interface Oklab {
  readonly L: number
  readonly a: number
  readonly b: number
}

function rgbToOklab(rgb: RgbColor): Oklab {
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

function oklabToRgb(lab: Oklab): RgbColor {
  const l_ = lab.L + 0.3963377774 * lab.a + 0.2158037573 * lab.b
  const m_ = lab.L - 0.1055613458 * lab.a - 0.0638541728 * lab.b
  const s_ = lab.L - 0.0894841775 * lab.a - 1.291485548 * lab.b

  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_

  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const b = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s

  return {
    r: linearChannelToSrgb(r),
    g: linearChannelToSrgb(g),
    b: linearChannelToSrgb(b),
  }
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

/**
 * Derive all 9 semantic palette tokens from 4 core colors + appearance using OKLab,
 * including OLED pure-black floor protection (`relativeLuminance(bg) < 0.005`).
 */
export function derivePaletteTokens(core: CorePalette): DerivedPaletteTokens {
  const bg = normalizeHex(core.bg) ?? '#121316'
  const bgElevated = normalizeHex(core.bgElevated) ?? '#18191d'
  const fg = normalizeHex(core.fg) ?? '#ececef'
  const accent = normalizeHex(core.accent) ?? '#6b9bff'
  const isLight = core.appearance === 'light'
  const bgLum = relativeLuminance(bg)
  const isNearPureBlack = bgLum < 0.005

  const surface = mixOklab(bgElevated, fg, isLight ? 0.045 : 0.075)

  // fgMuted: start at 0.40 (light) / 0.38 (dark), step down by 0.04 until contrast >= 4.55 or t <= 0.10
  let t = isLight ? 0.40 : 0.38
  let fgMuted = mixOklab(fg, bg, t)
  while (contrastRatio(fgMuted, bg) < 4.55 && t > 0.10 + 1e-6) {
    t = Math.max(0.10, Number((t - 0.04).toFixed(4)))
    fgMuted = mixOklab(fg, bg, t)
  }

  const borderBase = isNearPureBlack ? bgElevated : bg
  const border = mixOklab(borderBase, fg, isLight ? 0.095 : 0.13)

  const codeBg = isLight
    ? mixOklab(bg, fg, 0.032)
    : isNearPureBlack
      ? mixOklab(bgElevated, fg, 0.03)
      : mixOklab(bg, '#000000', 0.22)

  const whiteContrast = contrastRatio('#ffffff', accent)
  const darkContrast = contrastRatio('#111111', accent)
  const accentFg = whiteContrast >= darkContrast ? '#ffffff' : '#111111'

  return {
    appearance: core.appearance,
    bg,
    bgElevated,
    fg,
    accent,
    surface,
    fgMuted,
    border,
    codeBg,
    accentFg,
  }
}

export function wcagGrade(ratio: number): 'AAA' | 'AA' | 'LOW' {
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

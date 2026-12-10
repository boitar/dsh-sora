#!/usr/bin/env node
/**
 * UI/UX Pro Max Search (Zero-dependency Node 24+ ESM implementation)
 *
 * Offline BM25 search engine & design-system generator reading local `data/*.csv`
 * files so Windows/macOS environments without Python 3 can run all core queries
 * identically offline.
 *
 * Usage:
 *   node scripts/search.mjs "<query>" [--domain <domain>] [--stack <stack>] [-n 3] [--json] [--full]
 *   node scripts/search.mjs "<query>" --design-system [-p "Project Name"] [-f ascii|markdown]
 *   node scripts/search.mjs "<query>" --design-system --variance 8 --motion 7 --density 8
 *   node scripts/search.mjs "<query>" --design-system --tokens css|dtcg
 *   node scripts/search.mjs "<query>" --design-system --persist [-p "Project Name"] --output-dir "<dir>" [--page "dashboard"] [--force]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
export const DEFAULT_DATA_DIR = resolve(__dirname, '..', 'data')
export const MAX_RESULTS = 3
export const TRUNCATE_AT = 300

export const CSV_CONFIG = {
  style: {
    file: 'styles.csv',
    searchCols: ['Style ID', 'Style Category', 'Aliases', 'Keywords', 'Best For', 'Type', 'AI Prompt Keywords'],
    outputCols: [
      'Style ID', 'Style Category', 'Aliases', 'Status', 'Parent Style ID', 'Preferred Mode', 'Type',
      'Keywords', 'Primary Colors', 'Effects & Animation', 'Best For', 'Light Mode ✓', 'Dark Mode ✓',
      'Performance', 'Accessibility', 'Framework Compatibility', 'Complexity', 'AI Prompt Keywords',
      'CSS/Technical Keywords', 'Implementation Checklist', 'Design System Variables',
    ],
  },
  color: {
    file: 'colors.csv',
    searchCols: ['Product Type', 'Notes'],
    outputCols: [
      'Product Type', 'Primary', 'On Primary', 'Secondary', 'On Secondary', 'Accent', 'On Accent',
      'Background', 'Foreground', 'Card', 'Card Foreground', 'Muted', 'Muted Foreground', 'Border',
      'Destructive', 'On Destructive', 'Ring', 'Notes',
    ],
  },
  chart: {
    file: 'charts.csv',
    searchCols: ['Data Type', 'Keywords', 'Best Chart Type', 'When to Use', 'When NOT to Use', 'Accessibility Notes'],
    outputCols: [
      'Data Type', 'Keywords', 'Best Chart Type', 'Secondary Options', 'When to Use', 'When NOT to Use',
      'Data Volume Threshold', 'Color Guidance', 'Accessibility Grade', 'Accessibility Risk',
      'Accessibility Notes', 'A11y Fallback', 'Library Recommendation', 'Interactive Level',
    ],
  },
  landing: {
    file: 'landing.csv',
    searchCols: ['Pattern ID', 'Pattern Name', 'Aliases', 'Keywords', 'Conversion Optimization', 'Section Order'],
    outputCols: [
      'Pattern ID', 'Pattern Name', 'Aliases', 'Keywords', 'Section Order',
      'Primary CTA Placement', 'Color Strategy', 'Conversion Optimization',
    ],
  },
  product: {
    file: 'products.csv',
    searchCols: ['Product Type', 'Keywords', 'Primary Style Recommendation', 'Key Considerations'],
    outputCols: [
      'Product Type', 'Keywords', 'Primary Style Recommendation', 'Secondary Styles',
      'Landing Page Pattern', 'Dashboard Style (if applicable)', 'Color Palette Focus',
    ],
  },
  ux: {
    file: 'ux-guidelines.csv',
    searchCols: ['Category', 'Issue', 'Description', 'Platform'],
    outputCols: [
      'Category', 'Issue', 'Platform', 'Description', 'Do', "Don't",
      'Code Example Good', 'Code Example Bad', 'Severity',
    ],
  },
  typography: {
    file: 'typography.csv',
    searchCols: ['Font Pairing Name', 'Category', 'Mood/Style Keywords', 'Best For', 'Heading Font', 'Body Font'],
    outputCols: [
      'Font Pairing Name', 'Category', 'Heading Font', 'Body Font', 'Mood/Style Keywords',
      'Best For', 'Google Fonts URL', 'CSS Import', 'Tailwind Config', 'Notes',
    ],
  },
  icons: {
    file: 'icons.csv',
    searchCols: ['Category', 'Icon Name', 'Keywords', 'Best For', 'Library'],
    outputCols: [
      'Category', 'Icon Name', 'Keywords', 'Library', 'Import Code',
      'Usage', 'Best For', 'Style', 'Semantic Role', 'Allowed Contexts',
    ],
  },
  gsap: {
    file: 'motion.csv',
    searchCols: ['Category', 'Intensity Tier', 'Keywords', 'Trigger'],
    outputCols: [
      'Category', 'Intensity Tier', 'Trigger', 'Duration', 'Easing',
      'GSAP Snippet', 'Framework Notes', 'Do', "Don't", 'Performance Notes',
    ],
  },
  react: {
    file: 'react-performance.csv',
    searchCols: ['Category', 'Issue', 'Keywords', 'Description'],
    outputCols: [
      'Category', 'Issue', 'Platform', 'Description', 'Do', "Don't",
      'Code Example Good', 'Code Example Bad', 'Severity',
    ],
  },
  web: {
    file: 'app-interface.csv',
    searchCols: ['Category', 'Issue', 'Keywords', 'Description'],
    outputCols: [
      'Category', 'Issue', 'Platform', 'Description', 'Do', "Don't",
      'Code Example Good', 'Code Example Bad', 'Severity',
    ],
  },
  'google-fonts': {
    file: 'google-fonts.csv',
    searchCols: ['Family', 'Category', 'Stroke', 'Classifications', 'Keywords', 'Subsets', 'Designers'],
    outputCols: [
      'Family', 'Category', 'Stroke', 'Classifications', 'Styles', 'Variable Axes',
      'Subsets', 'Designers', 'Popularity Rank', 'Google Fonts URL',
    ],
  },
}

export const STACK_CONFIG = {
  react: { file: 'stacks/react.csv' },
  nextjs: { file: 'stacks/nextjs.csv' },
  vue: { file: 'stacks/vue.csv' },
  svelte: { file: 'stacks/svelte.csv' },
  astro: { file: 'stacks/astro.csv' },
  swiftui: { file: 'stacks/swiftui.csv' },
  'react-native': { file: 'stacks/react-native.csv' },
  flutter: { file: 'stacks/flutter.csv' },
  nuxtjs: { file: 'stacks/nuxtjs.csv' },
  'nuxt-ui': { file: 'stacks/nuxt-ui.csv' },
  'html-tailwind': { file: 'stacks/html-tailwind.csv' },
  shadcn: { file: 'stacks/shadcn.csv' },
  'jetpack-compose': { file: 'stacks/jetpack-compose.csv' },
  threejs: { file: 'stacks/threejs.csv' },
  angular: { file: 'stacks/angular.csv' },
  laravel: { file: 'stacks/laravel.csv' },
  javafx: { file: 'stacks/javafx.csv' },
  wpf: { file: 'stacks/wpf.csv' },
  winui: { file: 'stacks/winui.csv' },
  avalonia: { file: 'stacks/avalonia.csv' },
  uno: { file: 'stacks/uno.csv' },
  uwp: { file: 'stacks/uwp.csv' },
  'pyside6-qss': { file: 'stacks/pyside6-qss.csv' },
}

export const AVAILABLE_DOMAINS = Object.keys(CSV_CONFIG)
export const AVAILABLE_STACKS = Object.keys(STACK_CONFIG)

const STACK_COLS = {
  searchCols: ['Category', 'Guideline', 'Description', 'Do', "Don't", 'Code Good', 'Code Bad'],
  outputCols: [
    'Category', 'Guideline', 'Description', 'Do', "Don't",
    'Code Good', 'Code Bad', 'Severity', 'Docs URL', 'Applies To', 'Status', 'Verified At',
  ],
}

export const UNTRUNCATED_COLS = new Set([
  'Code Example Good', 'Code Example Bad', 'Code Good', 'Code Bad',
  'Implementation Checklist', 'Design System Variables', 'CSS Import',
  'Tailwind Config', 'GSAP Snippet',
])

const STOPWORDS = new Set([
  'to', 'in', 'on', 'at', 'is', 'of', 'by', 'or', 'an', 'if', 'no', 'so',
  'do', 'be', 'we', 'it', 'as', 'the', 'and', 'for', 'are', 'was',
])

const SYNONYMS = [
  ['customisation', 'customization'],
  ['organisation', 'organization'],
  ['e-commerce', 'ecommerce'],
  ['light-mode', 'light'],
  ['lightmode', 'light'],
  ['behaviour', 'behavior'],
  ['dark-mode', 'dark'],
  ['darkmode', 'dark'],
  ['colours', 'colors'],
  ['sign-up', 'signup'],
  ['colour', 'color'],
  ['log-in', 'login'],
  ['ux/ui', 'ux ui'],
  ['a11y', 'accessibility'],
  ['q&a', 'question answer'],
  ['nav', 'navigation'],
]

const DOMAIN_DETECT_KEYWORDS = {
  chart: ['chart', 'graph', 'plot', 'bar', 'pie', 'donut', 'heatmap', 'funnel', 'sparkline', 'dataviz', 'visualization', 'timeline', 'histogram', 'scatter'],
  color: ['color', 'palette', 'hex', 'theme', 'contrast', 'swatch', 'brand color'],
  typography: ['font', 'typography', 'typeface', 'pairing', 'serif', 'sans-serif', 'monospace', 'heading font'],
  'google-fonts': ['google font', 'google-font', 'variable font', 'subsets', 'stroke'],
  icons: ['icon', 'lucide', 'phosphor', 'heroicons', 'svg icon', 'glyph'],
  gsap: ['gsap', 'scrolltrigger', 'animation', 'motion', 'stagger', 'parallax', 'micro-interaction', 'transition'],
  landing: ['landing', 'hero', 'cta', 'pricing', 'testimonial', 'conversion', 'social proof', 'above the fold'],
  react: ['rerender', 'memo', 'usememo', 'usecallback', 'suspense', 'waterfall', 'hydration', 'react performance'],
  web: ['ios', 'android', 'safe area', 'dynamic type', 'haptic', 'touch target', 'accessibilitylabel', 'mobile app'],
  ux: ['ux', 'usability', 'accessibility', 'wcag', 'focus', 'modal', 'form', 'validation', 'keyboard', 'aria', 'skeleton', 'loading', 'error'],
  product: ['saas', 'ecommerce', 'fintech', 'healthcare', 'dashboard', 'marketplace', 'portfolio', 'banking', 'analytics', 'education', 'booking', 'spa', 'wellness'],
  style: ['glassmorphism', 'minimalism', 'brutalism', 'bento', 'neumorphism', 'claymorphism', 'swiss', 'editorial', 'dark mode', 'style'],
}

const DIAL_TIERS = {
  variance: [
    [1, 3, { label: 'Centered / Minimal', styleKeywords: ['Minimalism', 'centered', 'symmetric', 'grid-based'] }],
    [4, 7, { label: 'Balanced / Modern', styleKeywords: ['modern', 'structured', 'balanced'] }],
    [8, 10, { label: 'Bold / Asymmetric', styleKeywords: ['Brutalism', 'Bento Grids', 'asymmetric', 'experimental'] }],
  ],
  motion: [
    [1, 3, { label: 'Subtle', tier: 'Subtle' }],
    [4, 7, { label: 'Standard', tier: 'Standard' }],
    [8, 10, { label: 'Complex', tier: 'Complex' }],
  ],
  density: [
    [1, 3, { label: 'Spacious', spacing: { xs: '4px', sm: '8px', md: '24px', lg: '32px', xl: '48px', '2xl': '64px', '3xl': '96px' } }],
    [4, 7, { label: 'Standard', spacing: { xs: '4px', sm: '8px', md: '16px', lg: '24px', xl: '32px', '2xl': '48px', '3xl': '64px' } }],
    [8, 10, { label: 'Dense / Dashboard', spacing: { xs: '2px', sm: '4px', md: '8px', lg: '12px', xl: '16px', '2xl': '24px', '3xl': '32px' } }],
  ],
}

const DARK_QUERY_MARKERS = [
  'dark mode', 'dark theme', 'dark ui', 'dark-mode', 'darkmode', 'night mode', 'midnight', 'oled',
]

const SEMANTIC_COLOR_ENTRIES = [
  ['Primary', 'primary', '--color-primary'],
  ['On Primary', 'on_primary', '--color-on-primary'],
  ['Secondary', 'secondary', '--color-secondary'],
  ['On Secondary', 'on_secondary', '--color-on-secondary'],
  ['Accent', 'accent', '--color-accent'],
  ['On Accent', 'on_accent', '--color-on-accent'],
  ['Background', 'background', '--color-background'],
  ['Foreground', 'foreground', '--color-foreground'],
  ['Card', 'card', '--color-card'],
  ['Card Foreground', 'card_foreground', '--color-card-foreground'],
  ['Muted', 'muted', '--color-muted'],
  ['Muted Foreground', 'muted_foreground', '--color-muted-foreground'],
  ['Border', 'border', '--color-border'],
  ['Destructive', 'destructive', '--color-destructive'],
  ['On Destructive', 'on_destructive', '--color-on-destructive'],
  ['Ring', 'ring', '--color-ring'],
]

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SYNONYM_REGEXES = SYNONYMS.map(([variant, canonical]) => [
  new RegExp(`(?<!\\w)${escapeRegExp(variant)}(?!\\w)`, 'gi'),
  canonical,
])

export function normalizeText(text) {
  let out = String(text ?? '')
  for (const [re, canonical] of SYNONYM_REGEXES) {
    out = out.replace(re, canonical)
  }
  return out
}

/**
 * RFC 4180 compliant CSV parser supporting quoted fields, escaped quotes (""),
 * CRLF/LF newlines inside quotes, and UTF-8 BOM stripping.
 */
export function parseCsv(rawText) {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }

  if (rows.length === 0) return []
  const headers = rows[0]
  const records = []
  for (let r = 1; r < rows.length; r += 1) {
    const cols = rows[r]
    if (cols.length === 1 && cols[0].trim() === '') continue
    const obj = {}
    for (let c = 0; c < headers.length; c += 1) {
      obj[headers[c]] = cols[c] ?? ''
    }
    records.push(obj)
  }
  return records
}

export class BM25 {
  constructor(k1 = 1.5, b = 0.75) {
    this.k1 = k1
    this.b = b
    this.corpus = []
    this.docLengths = []
    this.avgdl = 1
    this.idf = new Map()
    this.docFreqs = new Map()
    this.termFreqs = []
    this.N = 0
  }

  tokenize(text) {
    const normalized = normalizeText(String(text ?? '').toLowerCase())
    const cleaned = normalized.replace(/[^\p{L}\p{N}_\s]/gu, ' ')
    return cleaned
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOPWORDS.has(w))
  }

  fit(documents) {
    this.corpus = documents.map((doc) => this.tokenize(doc))
    this.N = this.corpus.length
    if (this.N === 0) return
    this.docLengths = this.corpus.map((d) => d.length)
    const totalLen = this.docLengths.reduce((a, b) => a + b, 0)
    this.avgdl = totalLen / this.N || 1

    this.termFreqs = []
    this.docFreqs = new Map()
    for (const doc of this.corpus) {
      const tf = new Map()
      for (const word of doc) {
        tf.set(word, (tf.get(word) ?? 0) + 1)
      }
      this.termFreqs.push(tf)
      for (const word of tf.keys()) {
        this.docFreqs.set(word, (this.docFreqs.get(word) ?? 0) + 1)
      }
    }

    this.idf = new Map()
    for (const [word, freq] of this.docFreqs.entries()) {
      this.idf.set(word, Math.log((this.N - freq + 0.5) / (freq + 0.5) + 1))
    }
  }

  score(query) {
    const queryTokens = this.tokenize(query)
    const scores = []
    for (let idx = 0; idx < this.N; idx += 1) {
      let total = 0
      const docLen = this.docLengths[idx]
      const tfMap = this.termFreqs[idx]
      for (const token of queryTokens) {
        const idf = this.idf.get(token)
        if (idf === undefined) continue
        const tf = tfMap.get(token) ?? 0
        if (tf === 0) continue
        const num = tf * (this.k1 + 1)
        const den = tf + this.k1 * (1 - this.b + (this.b * docLen) / this.avgdl)
        total += (idf * num) / den
      }
      scores.push([idx, total])
    }
    scores.sort((a, b) => b[1] - a[1])
    return scores
  }
}

const csvCache = new Map()

function loadCsvRows(filepath) {
  if (csvCache.has(filepath)) return csvCache.get(filepath)
  if (!existsSync(filepath)) return null
  const rows = parseCsv(readFileSync(filepath, 'utf8'))
  csvCache.set(filepath, rows)
  return rows
}

export function detectDomain(query) {
  const lowered = normalizeText(String(query ?? '').toLowerCase())
  const scored = []
  for (const [domain, keywords] of Object.entries(DOMAIN_DETECT_KEYWORDS)) {
    let hits = 0
    for (const kw of keywords) {
      if (lowered.includes(kw)) hits += kw.includes(' ') ? 2 : 1
    }
    if (hits > 0) scored.push([domain, hits])
  }
  scored.sort((a, b) => b[1] - a[1])
  if (scored.length === 0) return { domain: 'style', runnerUp: null }
  return { domain: scored[0][0], runnerUp: scored[1]?.[0] ?? null }
}

function searchCsvFile(filepath, searchCols, outputCols, query, maxResults) {
  const rows = loadCsvRows(filepath)
  if (!rows) {
    return { error: `Data file not found: ${filepath}`, results: [] }
  }
  const activeRows = rows.filter((r) => String(r.Status ?? '').toLowerCase() !== 'deprecated')
  const workingRows = activeRows.length > 0 ? activeRows : rows
  const docs = workingRows.map((row) => searchCols.map((c) => row[c] ?? '').join(' '))
  const bm25 = new BM25()
  bm25.fit(docs)
  const ranked = bm25.score(query)
  const results = []
  for (const [idx, score] of ranked.slice(0, maxResults)) {
    if (score <= 0) continue
    const row = workingRows[idx]
    const picked = {}
    for (const col of outputCols) {
      if (Object.prototype.hasOwnProperty.call(row, col)) {
        picked[col] = row[col]
      }
    }
    results.push(picked)
  }
  return { results }
}

export function searchDomain(query, domain = null, maxResults = MAX_RESULTS, dataDir = DEFAULT_DATA_DIR) {
  let resolvedDomain = domain
  let autoDetected = false
  let runnerUpDomain = null
  if (!resolvedDomain) {
    const det = detectDomain(query)
    resolvedDomain = det.domain
    runnerUpDomain = det.runnerUp
    autoDetected = true
  }
  const cfg = CSV_CONFIG[resolvedDomain]
  if (!cfg) {
    return { error: `Unknown domain "${resolvedDomain}". Available: ${AVAILABLE_DOMAINS.join(', ')}` }
  }
  const filepath = join(dataDir, cfg.file)
  const { error, results } = searchCsvFile(filepath, cfg.searchCols, cfg.outputCols, query, maxResults)
  if (error) return { error }
  return {
    domain: resolvedDomain,
    auto_detected: autoDetected,
    runner_up_domain: runnerUpDomain,
    query,
    file: cfg.file,
    count: results.length,
    results,
  }
}

export function searchStack(query, stack, maxResults = MAX_RESULTS, dataDir = DEFAULT_DATA_DIR) {
  const cfg = STACK_CONFIG[stack]
  if (!cfg) {
    return { error: `Unknown stack "${stack}". Available: ${AVAILABLE_STACKS.join(', ')}` }
  }
  const filepath = join(dataDir, cfg.file)
  const { error, results } = searchCsvFile(filepath, STACK_COLS.searchCols, STACK_COLS.outputCols, query, maxResults)
  if (error) return { error }
  return {
    stack,
    query,
    file: cfg.file,
    count: results.length,
    results,
  }
}

function resolveDial(dialName, value) {
  if (value === undefined || value === null) return null
  const clamped = Math.max(1, Math.min(10, Number(value)))
  for (const [lo, hi, info] of DIAL_TIERS[dialName]) {
    if (clamped >= lo && clamped <= hi) return { ...info, value: clamped }
  }
  return null
}

function relativeLuminance(hexColor) {
  if (!hexColor) return null
  let v = String(hexColor).trim().replace(/^#/, '')
  if (v.length === 3) v = v.split('').map((c) => c + c).join('')
  if (!/^[0-9a-fA-F]{6}$/.test(v)) return null
  const channels = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
  const lin = channels.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}

function deriveDarkPalette(palette) {
  return {
    ...palette,
    Background: '#0F172A',
    Foreground: '#F8FAFC',
    Card: '#111827',
    'Card Foreground': '#F8FAFC',
    Muted: '#1E293B',
    'Muted Foreground': '#CBD5E1',
    Border: '#334155',
    Ring: palette.Accent || palette.Primary || '#60A5FA',
  }
}

function slugify(name) {
  return String(name || 'project')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'project'
}

export function generateDesignSystem(query, options = {}) {
  const {
    projectName = null,
    format = 'ascii',
    persist = false,
    page = null,
    outputDir = null,
    variance = null,
    motion = null,
    density = null,
    tokens = null,
    force = false,
    dataDir = DEFAULT_DATA_DIR,
  } = options

  const vDial = resolveDial('variance', variance)
  const mDial = resolveDial('motion', motion)
  const dDial = resolveDial('density', density)

  const productRes = searchDomain(query, 'product', 1, dataDir)
  const product = productRes.results?.[0] ?? {}
  const category = product['Product Type'] || 'General Web Application'

  const styleQuery = vDial ? `${query} ${vDial.styleKeywords.join(' ')}` : query
  const styleRes = searchDomain(styleQuery, 'style', 3, dataDir)
  const style = styleRes.results?.[0] ?? {}

  const colorRes = searchDomain(`${category} ${query}`, 'color', 5, dataDir)
  const rawColors = colorRes.results ?? []
  const wantsDark = DARK_QUERY_MARKERS.some((m) => String(query).toLowerCase().includes(m))
    || String(style['Preferred Mode'] ?? '').toLowerCase() === 'dark'
  const mode = wantsDark ? 'dark' : 'light'

  let palette = rawColors.find((p) => p['Product Type'] === category) ?? rawColors[0] ?? {}
  if (mode === 'dark') {
    const lum = relativeLuminance(palette.Background)
    if (lum === null || lum >= 0.18) {
      const darkCandidate = rawColors.find((p) => {
        const l = relativeLuminance(p.Background)
        return l !== null && l < 0.18
      })
      palette = darkCandidate ?? deriveDarkPalette(palette)
    }
  }

  const landingRes = searchDomain(query, 'landing', 2, dataDir)
  const landing = landingRes.results?.[0] ?? {}

  const typoRes = searchDomain(query, 'typography', 2, dataDir)
  const typography = typoRes.results?.[0] ?? {}

  let motionSnippet = null
  if (mDial) {
    const motionRes = searchDomain(`${mDial.tier} ${query}`, 'gsap', 1, dataDir)
    motionSnippet = motionRes.results?.[0] ?? null
  }

  // Pull matching anti-patterns / reasoning rule from ui-reasoning.csv if present
  const reasoningRows = loadCsvRows(join(dataDir, 'ui-reasoning.csv')) ?? []
  let reasoning = reasoningRows.find((r) => (r.UI_Category || '').toLowerCase() === category.toLowerCase())
  if (!reasoning && reasoningRows.length > 0) {
    const rBm25 = new BM25()
    rBm25.fit(reasoningRows.map((r) => `${r.UI_Category ?? ''} ${r.Recommended_Pattern ?? ''} ${r.Style_Priority ?? ''}`))
    const top = rBm25.score(`${category} ${query}`)[0]
    if (top && top[1] > 0) reasoning = reasoningRows[top[0]]
  }

  const spacing = dDial?.spacing ?? {
    xs: '4px', sm: '8px', md: '16px', lg: '24px', xl: '32px', '2xl': '48px', '3xl': '64px',
  }

  const resolvedProject = projectName || query.trim() || 'Untitled Project'
  const colorTokens = {}
  for (const [csvCol, key] of SEMANTIC_COLOR_ENTRIES) {
    if (palette[csvCol]) colorTokens[key] = palette[csvCol]
  }

  const designSystem = {
    project: resolvedProject,
    query,
    mode,
    category,
    pattern: {
      name: landing['Pattern Name'] || reasoning?.Recommended_Pattern || 'Structured Modular Layout',
      sections: landing['Section Order'] || '',
      cta: landing['Primary CTA Placement'] || '',
    },
    style: {
      id: style['Style ID'] || '',
      name: style['Style Category'] || product['Primary Style Recommendation'] || 'Clean Minimalism',
      keywords: style.Keywords || '',
      effects: style['Effects & Animation'] || reasoning?.Key_Effects || '',
      accessibility: style.Accessibility || 'WCAG AA (>=4.5:1 body text)',
    },
    colors: colorTokens,
    typography: {
      pairing: typography['Font Pairing Name'] || 'System Sans + Mono',
      heading: typography['Heading Font'] || 'Inter',
      body: typography['Body Font'] || 'Inter',
      mood: typography['Mood/Style Keywords'] || '',
      notes: typography.Notes || '',
    },
    spacing,
    dials: {
      ...(vDial ? { variance: { value: vDial.value, label: vDial.label } } : {}),
      ...(mDial ? { motion: { value: mDial.value, label: mDial.label } } : {}),
      ...(dDial ? { density: { value: dDial.value, label: dDial.label } } : {}),
    },
    motion: motionSnippet,
    anti_patterns: reasoning?.Anti_Patterns || 'Avoid emoji as UI icons, low-contrast muted text, and layout-shifting hover animations.',
  }

  let text = format === 'markdown' ? formatDesignSystemMarkdown(designSystem) : formatDesignSystemAscii(designSystem)
  if (tokens === 'css') {
    text += `\n\n${formatTokensCss(designSystem)}`
  } else if (tokens === 'dtcg') {
    text += `\n\n${JSON.stringify(buildDtcgTokens(designSystem), null, 2)}`
  }

  let persistence = null
  if (persist) {
    persistence = persistDesignSystem(designSystem, { outputDir: outputDir || process.cwd(), page, force, tokens })
  }

  return { design_system: designSystem, text, persistence }
}

function formatTokensCss(ds) {
  const lines = [':root {']
  for (const [, key, cssVar] of SEMANTIC_COLOR_ENTRIES) {
    if (ds.colors[key]) lines.push(`  ${cssVar}: ${ds.colors[key]};`)
  }
  for (const [k, v] of Object.entries(ds.spacing)) {
    lines.push(`  --space-${k}: ${v};`)
  }
  lines.push(`  --font-heading: "${ds.typography.heading}", system-ui, sans-serif;`)
  lines.push(`  --font-body: "${ds.typography.body}", system-ui, sans-serif;`)
  lines.push('}')
  return lines.join('\n')
}

function buildDtcgTokens(ds) {
  const colorGroup = {}
  for (const [, key] of SEMANTIC_COLOR_ENTRIES) {
    if (ds.colors[key]) colorGroup[key] = { $type: 'color', $value: ds.colors[key] }
  }
  const spaceGroup = {}
  for (const [k, v] of Object.entries(ds.spacing)) {
    spaceGroup[k] = { $type: 'dimension', $value: v }
  }
  return {
    $description: `DTCG tokens for ${ds.project} (${ds.mode} mode)`,
    color: colorGroup,
    spacing: spaceGroup,
    typography: {
      heading: { $type: 'fontFamily', $value: ds.typography.heading },
      body: { $type: 'fontFamily', $value: ds.typography.body },
    },
  }
}

function formatDesignSystemMarkdown(ds) {
  const lines = [
    `# Design System: ${ds.project}`,
    '',
    `- **Category:** ${ds.category}`,
    `- **Color Mode:** ${ds.mode}`,
    `- **Style:** ${ds.style.name}`,
    `- **Layout Pattern:** ${ds.pattern.name}`,
    '',
    '## Color Palette',
    '',
    '| Token | CSS Variable | Value |',
    '|-------|--------------|-------|',
  ]
  for (const [label, key, cssVar] of SEMANTIC_COLOR_ENTRIES) {
    if (ds.colors[key]) lines.push(`| ${label} | \`${cssVar}\` | \`${ds.colors[key]}\` |`)
  }
  lines.push(
    '',
    '## Typography',
    `- **Pairing:** ${ds.typography.pairing}`,
    `- **Heading:** ${ds.typography.heading}`,
    `- **Body:** ${ds.typography.body}`,
    '',
    '## Spacing Scale',
    ...Object.entries(ds.spacing).map(([k, v]) => `- \`--space-${k}\`: ${v}`),
    '',
    '## Key Effects & Motion',
    `- ${ds.style.effects || 'Subtle 150-200ms ease-out state transitions; respect prefers-reduced-motion.'}`,
  )
  if (ds.motion) {
    lines.push(`- **Motion Preset (${ds.motion['Intensity Tier']}):** ${ds.motion.Category} (${ds.motion.Duration}, ${ds.motion.Easing})`)
  }
  lines.push('', '## Anti-Patterns to Avoid', `- ${ds.anti_patterns}`)
  return lines.join('\n')
}

function formatDesignSystemAscii(ds) {
  const bar = '='.repeat(76)
  const lines = [
    bar,
    `DESIGN SYSTEM: ${ds.project.toUpperCase()} (${ds.mode.toUpperCase()} MODE)`,
    bar,
    `CATEGORY   : ${ds.category}`,
    `STYLE      : ${ds.style.name}`,
    `PATTERN    : ${ds.pattern.name}`,
    `TYPOGRAPHY : ${ds.typography.heading} / ${ds.typography.body} (${ds.typography.pairing})`,
    '-'.repeat(76),
    'COLORS:',
  ]
  for (const [label, key] of SEMANTIC_COLOR_ENTRIES) {
    if (ds.colors[key]) lines.push(`  ${label.padEnd(18)} ${ds.colors[key]}`)
  }
  lines.push('-'.repeat(76), 'SPACING:')
  lines.push('  ' + Object.entries(ds.spacing).map(([k, v]) => `${k}=${v}`).join('  '))
  if (ds.style.effects) {
    lines.push('-'.repeat(76), `EFFECTS    : ${ds.style.effects}`)
  }
  if (ds.motion) {
    lines.push(`MOTION     : [${ds.motion['Intensity Tier']}] ${ds.motion.Category} (${ds.motion.Duration}, ${ds.motion.Easing})`)
  }
  lines.push('-'.repeat(76), `AVOID      : ${ds.anti_patterns}`, bar)
  return lines.join('\n')
}

function persistDesignSystem(ds, { outputDir, page, force, tokens }) {
  const slug = slugify(ds.project)
  const dsDir = join(resolve(outputDir), 'design-system', slug)
  const masterPath = join(dsDir, 'MASTER.md')
  const createdFiles = []

  mkdirSync(dsDir, { recursive: true })
  if (existsSync(masterPath) && !force) {
    if (!page) {
      return {
        status: 'skipped_exists',
        design_system_dir: dsDir,
        created_files: [],
        message: `${masterPath} already exists; pass --force to overwrite.`,
      }
    }
  } else {
    writeFileSync(masterPath, `${formatDesignSystemMarkdown(ds)}\n`, 'utf8')
    createdFiles.push(masterPath)
  }

  if (tokens === 'css') {
    const cssPath = join(dsDir, 'tokens.css')
    writeFileSync(cssPath, `${formatTokensCss(ds)}\n`, 'utf8')
    createdFiles.push(cssPath)
  } else if (tokens === 'dtcg') {
    const dtcgPath = join(dsDir, 'tokens.json')
    writeFileSync(dtcgPath, `${JSON.stringify(buildDtcgTokens(ds), null, 2)}\n`, 'utf8')
    createdFiles.push(dtcgPath)
  }

  if (page) {
    const pagesDir = join(dsDir, 'pages')
    mkdirSync(pagesDir, { recursive: true })
    const pagePath = join(pagesDir, `${slugify(page)}.md`)
    if (!existsSync(pagePath) || force) {
      const content = [
        `# Page Override: ${page}`,
        '',
        `Inherits from \`../MASTER.md\` (${ds.project}).`,
        '',
        '## Overrides',
        '- Document only layout, density, or token deviations specific to this page.',
        '',
      ].join('\n')
      writeFileSync(pagePath, content, 'utf8')
      createdFiles.push(pagePath)
    }
  }

  return {
    status: 'success',
    design_system_dir: dsDir,
    created_files: createdFiles,
  }
}

export function formatSearchOutput(result, full = false) {
  if (result.error) return `Error: ${result.error}`
  const lines = []
  if (result.stack) {
    lines.push('## UI Pro Max Stack Guidelines')
    lines.push(`**Stack:** ${result.stack} | **Query:** ${result.query}`)
  } else {
    lines.push('## UI Pro Max Search Results')
    let note = result.domain
    if (result.auto_detected) {
      note += ' (auto-detected'
      if (result.runner_up_domain) note += `, runner-up: ${result.runner_up_domain}`
      note += ')'
    }
    lines.push(`**Domain:** ${note} | **Query:** ${result.query}`)
  }
  lines.push(`**Source:** ${result.file} | **Found:** ${result.count} results\n`)

  if (result.count === 0) {
    lines.push('No matches found. Retry with broader keywords or specify an explicit --domain or --stack.')
    return lines.join('\n')
  }

  result.results.forEach((row, i) => {
    lines.push(`### Result ${i + 1}`)
    for (const [k, v] of Object.entries(row)) {
      let s = String(v ?? '')
      if (!full && !UNTRUNCATED_COLS.has(k) && s.length > TRUNCATE_AT) {
        s = `${s.slice(0, TRUNCATE_AT)}...`
      }
      lines.push(`- **${k}:** ${s}`)
    }
    lines.push('')
  })
  return lines.join('\n')
}

export function parseCliArgs(argv) {
  const opts = {
    query: null,
    domain: null,
    stack: null,
    maxResults: MAX_RESULTS,
    json: false,
    full: false,
    designSystem: false,
    projectName: null,
    format: 'ascii',
    persist: false,
    page: null,
    outputDir: null,
    force: false,
    variance: null,
    motion: null,
    density: null,
    tokens: null,
    dataDir: DEFAULT_DATA_DIR,
    help: false,
  }

  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true
        break
      case '-d':
      case '--domain':
        opts.domain = next()
        break
      case '-s':
      case '--stack':
        opts.stack = next()
        break
      case '-n':
      case '--max-results':
        opts.maxResults = Math.max(1, Math.min(20, Number.parseInt(next(), 10) || MAX_RESULTS))
        break
      case '--json':
        opts.json = true
        break
      case '--full':
        opts.full = true
        break
      case '-ds':
      case '--design-system':
        opts.designSystem = true
        break
      case '-p':
      case '--project-name':
        opts.projectName = next()
        break
      case '-f':
      case '--format':
        opts.format = next()
        break
      case '--persist':
        opts.persist = true
        break
      case '--page':
        opts.page = next()
        break
      case '-o':
      case '--output-dir':
        opts.outputDir = next()
        break
      case '--force':
        opts.force = true
        break
      case '--variance':
        opts.variance = Number.parseInt(next(), 10)
        break
      case '--motion':
        opts.motion = Number.parseInt(next(), 10)
        break
      case '--density':
        opts.density = Number.parseInt(next(), 10)
        break
      case '--tokens':
        opts.tokens = next()
        break
      case '--data-dir':
        opts.dataDir = resolve(next())
        break
      case '--preview':
        // Accepted for parity with search.py CLI flags (no-op in pure CLI mode)
        break
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`)
        }
        positional.push(arg)
    }
  }
  opts.query = positional.join(' ').trim()
  return opts
}

export function runCli(argv) {
  const opts = parseCliArgs(argv)
  if (opts.help || !opts.query) {
    return [
      'Usage: node scripts/search.mjs "<query>" [options]',
      `Domains: ${AVAILABLE_DOMAINS.join(', ')}`,
      `Stacks:  ${AVAILABLE_STACKS.join(', ')}`,
      'Options: --domain/-d, --stack/-s, --max-results/-n, --json, --full,',
      '         --design-system/-ds, --project-name/-p, --format/-f ascii|markdown,',
      '         --variance 1-10, --motion 1-10, --density 1-10, --tokens css|dtcg,',
      '         --persist, --output-dir/-o, --page, --force',
    ].join('\n')
  }

  if (opts.designSystem) {
    const res = generateDesignSystem(opts.query, {
      projectName: opts.projectName,
      format: opts.format,
      persist: opts.persist,
      page: opts.page,
      outputDir: opts.outputDir,
      variance: opts.variance,
      motion: opts.motion,
      density: opts.density,
      tokens: opts.tokens,
      force: opts.force,
      dataDir: opts.dataDir,
    })
    if (opts.json) {
      return JSON.stringify({ design_system: res.design_system, persistence: res.persistence }, null, 2)
    }
    return res.text
  }

  const res = opts.stack
    ? searchStack(opts.query, opts.stack, opts.maxResults, opts.dataDir)
    : searchDomain(opts.query, opts.domain, opts.maxResults, opts.dataDir)

  if (opts.json) return JSON.stringify(res, null, 2)
  return formatSearchOutput(res, opts.full)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(__filename)
if (isMain) {
  try {
    console.log(runCli(process.argv.slice(2)))
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

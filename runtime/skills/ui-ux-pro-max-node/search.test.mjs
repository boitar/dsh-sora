import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  BM25,
  detectDomain,
  formatSearchOutput,
  generateDesignSystem,
  parseCsv,
  runCli,
  searchDomain,
  searchStack,
} from './search.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SEARCH_SCRIPT = resolve(__dirname, 'search.mjs')

function createFixtureDataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sora-uipro-test-'))
  mkdirSync(join(dir, 'stacks'), { recursive: true })

  writeFileSync(
    join(dir, 'styles.csv'),
    [
      'Style ID,Style Category,Aliases,Status,Parent Style ID,Preferred Mode,Type,Keywords,Primary Colors,Effects & Animation,Best For,Light Mode ✓,Dark Mode ✓,Performance,Accessibility,Framework Compatibility,Complexity,AI Prompt Keywords,CSS/Technical Keywords,Implementation Checklist,Design System Variables',
      'minimal-swiss,Minimalism & Swiss Style,clean minimal,active,,light,General,"minimalist, clean, whitespace, grid","#0F172A, #FFFFFF","Subtle 150ms transitions","SaaS dashboards, analytics",supported,supported,High,WCAG AAA,All,Low,"minimalist swiss clean","--radius: 6px","Use crisp 1px borders","--bg: #ffffff"',
      'oled-dark,Dark Mode OLED,midnight dark,active,,dark,General,"dark mode, oled, terminal, developer","#000000, #38BDF8","Crisp focus ring","Developer tools, consoles",not-recommended,supported,High,WCAG AA,All,Low,"oled dark developer","--bg: #000","Keep 4.5:1 text contrast","--bg: #000000"',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(dir, 'products.csv'),
    [
      'Product Type,Keywords,Primary Style Recommendation,Secondary Styles,Landing Page Pattern,Dashboard Style (if applicable),Color Palette Focus,Key Considerations',
      'SaaS Analytics,"saas, analytics, dashboard, metrics, b2b",Minimalism & Swiss Style,Bento Grids,Product Demo Hero,Dense KPI Grid,Cool slate and blue,"High contrast numbers and fast keyboard filtering"',
      'Developer Tool,"cli, ide, terminal, developer, code",Dark Mode OLED,Minimalism & Swiss Style,Interactive Code Hero,Command Workbench,Deep obsidian and cyan,"Zero clutter and monospace readability"',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(dir, 'colors.csv'),
    [
      'Product Type,Primary,On Primary,Secondary,On Secondary,Accent,On Accent,Background,Foreground,Card,Card Foreground,Muted,Muted Foreground,Border,Destructive,On Destructive,Ring,Notes',
      'SaaS Analytics,#2563EB,#FFFFFF,#F1F5F9,#0F172A,#0EA5E9,#FFFFFF,#FFFFFF,#0F172A,#F8FAFC,#0F172A,#F1F5F9,#475569,#E2E8F0,#DC2626,#FFFFFF,#2563EB,"Clean daylight SaaS palette"',
      'Developer Tool,#38BDF8,#082F49,#1E293B,#F8FAFC,#818CF8,#0F172A,#0B0F19,#F8FAFC,#111827,#F8FAFC,#1E293B,#94A3B8,#334155,#F87171,#450A0A,#38BDF8,"Dark OLED console palette"',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(dir, 'landing.csv'),
    [
      'Pattern ID,Pattern Name,Aliases,Keywords,Section Order,Primary CTA Placement,Color Strategy,Conversion Optimization',
      'demo-hero,Product Demo Hero,saas hero,"saas, hero, demo, dashboard","Hero -> Live Demo -> Features -> Pricing -> CTA",Above the fold,High contrast accent CTA,Show interactive UI immediately',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(dir, 'typography.csv'),
    [
      'Font Pairing Name,Category,Heading Font,Body Font,Mood/Style Keywords,Best For,Google Fonts URL,CSS Import,Tailwind Config,Notes',
      'Crisp Tech Sans,Sans-Serif,Plus Jakarta Sans,Inter,"modern, clean, saas, dashboard, developer",SaaS and developer interfaces,https://fonts.google.com,,,Excellent tabular digits',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(dir, 'ux-guidelines.csv'),
    [
      'Category,Issue,Platform,Description,Do,"Don\'t",Code Example Good,Code Example Bad,Severity',
      'Accessibility,Focus Ring Visibility,Web,"Keyboard focus must remain clearly visible on modals and controls.","Use 2px solid focus-visible outline","Never set outline: none without replacement","button:focus-visible { outline: 2px solid currentColor; }","button:focus { outline: none; }",CRITICAL',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(dir, 'motion.csv'),
    [
      'Category,Intensity Tier,Keywords,Trigger,Duration,Easing,GSAP Snippet,Framework Notes,Do,"Don\'t",Performance Notes',
      'Reveal,Standard,"scroll, reveal, stagger, dashboard",ScrollTrigger,0.45s,power2.out,"gsap.from(el, { y: 12, opacity: 0 })",Respect reduced motion,Animate transform/opacity,Avoid animating width/height,GPU composited',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(dir, 'ui-reasoning.csv'),
    [
      'UI_Category,Recommended_Pattern,Style_Priority,Color_Mood,Typography_Mood,Key_Effects,Anti_Patterns,Decision_Rules,Severity',
      'SaaS Analytics,Product Demo Hero,Minimalism & Swiss Style,Neutral slate + blue,Tabular sans,Crisp 150ms hover states,Avoid rainbow gradients and decorative emoji icons,Prioritize readability,HIGH',
    ].join('\n'),
    'utf8',
  )

  writeFileSync(
    join(dir, 'stacks', 'nextjs.csv'),
    [
      'Category,Guideline,Description,Do,"Don\'t",Code Good,Code Bad,Severity,Docs URL,Applies To,Status,Verified At',
      'Performance,Streaming Suspense Boundaries,"Wrap slow async server components in React Suspense for instant shell rendering.","Use <Suspense fallback={<Skeleton />}> around slow data fetches","Do not await unrelated DB calls sequentially in root layout","<Suspense fallback={<Skeleton />}><Feed /></Suspense>","const a = await getA(); const b = await getB();",HIGH,https://nextjs.org,nextjs 16,active,2026-01-01',
    ].join('\n'),
    'utf8',
  )

  return dir
}

describe('ui-ux-pro-max Node 24 search.mjs', () => {
  it('parses RFC 4180 CSV with BOM, escaped quotes, and multiline quoted cells', () => {
    const csv = '\uFEFFName,Description,Note\r\n"Alpha","Line 1\nLine ""2""","ok, comma"\r\nBeta,Plain,Value\n'
    const rows = parseCsv(csv)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].Name, 'Alpha')
    assert.equal(rows[0].Description, 'Line 1\nLine "2"')
    assert.equal(rows[0].Note, 'ok, comma')
    assert.equal(rows[1].Name, 'Beta')
  })

  it('ranks relevant documents higher with BM25 and synonym normalization', () => {
    const bm25 = new BM25()
    bm25.fit([
      'minimalist light dashboard layout',
      'dark mode oled terminal developer interface',
      'accessibility focus keyboard navigation',
    ])
    const darkScores = bm25.score('dark-mode developer')
    assert.equal(darkScores[0][0], 1)
    assert.ok(darkScores[0][1] > 0)

    const a11yScores = bm25.score('a11y nav')
    assert.equal(a11yScores[0][0], 2)
  })

  it('supports domain search, auto-detection, and stack search against local CSVs', () => {
    const dataDir = createFixtureDataDir()
    try {
      const auto = detectDomain('keyboard focus modal accessibility')
      assert.equal(auto.domain, 'ux')

      const uxRes = searchDomain('keyboard focus modal', null, 3, dataDir)
      assert.equal(uxRes.domain, 'ux')
      assert.equal(uxRes.auto_detected, true)
      assert.equal(uxRes.count, 1)
      assert.equal(uxRes.results[0].Issue, 'Focus Ring Visibility')

      const text = formatSearchOutput(uxRes)
      assert.match(text, /UI Pro Max Search Results/)
      assert.match(text, /Focus Ring Visibility/)

      const stackRes = searchStack('streaming suspense', 'nextjs', 3, dataDir)
      assert.equal(stackRes.stack, 'nextjs')
      assert.equal(stackRes.count, 1)
      assert.equal(stackRes.results[0].Guideline, 'Streaming Suspense Boundaries')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('generates design systems with dials, dark mode derivation, tokens, and persistence', () => {
    const dataDir = createFixtureDataDir()
    const outRoot = mkdtempSync(join(tmpdir(), 'dsh-sora-uipro-out-'))
    try {
      const ds = generateDesignSystem('saas analytics dark mode dashboard', {
        projectName: 'Ops Console',
        format: 'markdown',
        variance: 2,
        motion: 5,
        density: 9,
        tokens: 'css',
        persist: true,
        page: 'overview',
        outputDir: outRoot,
        dataDir,
      })

      assert.equal(ds.design_system.mode, 'dark')
      assert.equal(ds.design_system.spacing.md, '8px')
      assert.equal(ds.design_system.dials.density.value, 9)
      assert.ok(ds.design_system.motion)
      assert.match(ds.text, /# Design System: Ops Console/)
      assert.match(ds.text, /--color-background:/)
      assert.equal(ds.persistence.status, 'success')

      const masterPath = join(outRoot, 'design-system', 'ops-console', 'MASTER.md')
      const pagePath = join(outRoot, 'design-system', 'ops-console', 'pages', 'overview.md')
      const cssPath = join(outRoot, 'design-system', 'ops-console', 'tokens.css')
      assert.ok(existsSync(masterPath))
      assert.ok(existsSync(pagePath))
      assert.ok(existsSync(cssPath))
      assert.match(readFileSync(masterPath, 'utf8'), /Ops Console/)

      // Without --force, re-persisting MASTER.md skips overwrite safely
      const second = generateDesignSystem('saas analytics', {
        projectName: 'Ops Console',
        persist: true,
        outputDir: outRoot,
        dataDir,
      })
      assert.equal(second.persistence.status, 'skipped_exists')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
      rmSync(outRoot, { recursive: true, force: true })
    }
  })

  it('runs cleanly as a standalone Node 24 CLI process in JSON and ASCII modes', () => {
    const dataDir = createFixtureDataDir()
    try {
      const jsonOut = runCli(['saas analytics', '--design-system', '-p', 'Demo App', '--json', '--data-dir', dataDir])
      const parsed = JSON.parse(jsonOut)
      assert.equal(parsed.design_system.project, 'Demo App')

      const cliStdout = execFileSync(
        process.execPath,
        [SEARCH_SCRIPT, 'streaming suspense', '--stack', 'nextjs', '--data-dir', dataDir],
        { encoding: 'utf8' },
      )
      assert.match(cliStdout, /Streaming Suspense Boundaries/)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

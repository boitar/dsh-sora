#!/usr/bin/env node
/**
 * DSH Sora v0.2.4 Phase 1 reproducible performance benchmark suite.
 *
 * Strictly zero external network calls, creates synthetic datasets under OS temp
 * (`os.tmpdir()`), and cleans up every temporary file/worker upon completion.
 *
 * Benchmarks:
 * 1. 500-session full-source scan: p50 latency (ms), open/realpath/lstat counts, peak RSS (MiB)
 * 2. 2,000-session full-source first scan vs warm cache hit: p50 latency (ms),
 *    main-thread max event loop delay (ms via `monitorEventLoopDelay`), peak RSS (MiB)
 * 3. OpenCode unindexed SQLite (500 sessions / 5,000 messages / 5,000 parts): scan latency (ms)
 * 4. Prompt Stash 16 MiB attachment read via `RootFSHelperClient`: latency (ms) & peak RSS (MiB)
 * 5. Optional `--app-path <App.app>`: cold-start stage timings (launch -> DSH HTTP ready -> HTML shell ready)
 */

import { randomBytes } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { SessionImportEngine } from '../plugins/session-import/src/index.ts'

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function mib(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2))
}

async function createCodexDataset(dir, count, messagesPerSession = 10) {
  await mkdir(dir, { recursive: true })
  const batchSize = 100
  for (let start = 0; start < count; start += batchSize) {
    const tasks = []
    for (let i = start; i < Math.min(count, start + batchSize); i += 1) {
      const baseTs = 1735000000000 + i * 60_000
      const lines = [
        JSON.stringify({
          type: 'session_meta',
          timestamp: baseTs,
          payload: { id: `bench-cx-${i}`, cwd: dir, title: `Benchmark Session ${i}` },
        }),
      ]
      for (let m = 0; m < messagesPerSession; m += 1) {
        const isUser = m % 2 === 0
        lines.push(
          JSON.stringify({
            type: 'event_msg',
            timestamp: baseTs + (m + 1) * 1000,
            payload: {
              type: isUser ? 'user_message' : 'agent_message',
              message: isUser
                ? `Prompt ${i}-${m}: analyze architecture and optimize scan latency`
                : `Response ${i}-${m}: completed analysis with deterministic summary output`,
            },
          }),
        )
      }
      tasks.push(writeFile(join(dir, `rollout-${String(i).padStart(5, '0')}.jsonl`), `${lines.join('\n')}\n`, 'utf8'))
    }
    await Promise.all(tasks)
  }
}

async function createOpenCodeDb(dbPath, sessions = 500, msgsPerSession = 10) {
  const db = new DatabaseSync(dbPath)
  // Intentionally omit secondary indexes to test worst-case unindexed tables.
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, type TEXT, data TEXT, time_created INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, type TEXT, data TEXT, time_created INTEGER);
  `)
  const insS = db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)')
  const insM = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
  const insP = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
  db.exec('BEGIN')
  for (let s = 0; s < sessions; s += 1) {
    const sid = `oc-bench-${s}`
    const t0 = 1735100000000 + s * 10_000
    insS.run(sid, null, `OpenCode Bench ${s}`, '/tmp/bench-proj', t0, t0 + msgsPerSession * 100)
    for (let m = 0; m < msgsPerSession; m += 1) {
      const mid = `oc-m-${s}-${m}`
      const role = m % 2 === 0 ? 'user' : 'assistant'
      insM.run(mid, sid, role, 'chat', JSON.stringify({ role }), t0 + m * 100)
      insP.run(`oc-p-${s}-${m}`, mid, 'text', JSON.stringify({ type: 'text', text: `${role} turn ${s}:${m} payload` }), t0 + m * 100)
    }
  }
  db.exec('COMMIT')
  db.close()
}

async function benchSyscalls500(dir, dshHome, homeDir, expectedCount = 500) {
  const originals = []
  let openCalls = 0
  let realpathCalls = 0
  let lstatCalls = 0
  const track = (prop, cb) => {
    const orig = fsp[prop]
    originals.push(() => { fsp[prop] = orig })
    fsp[prop] = Object.assign((...args) => { cb(); return orig(...args) }, orig)
  }
  track('open', () => { openCalls += 1 })
  track('realpath', () => { realpathCalls += 1 })
  track('lstat', () => { lstatCalls += 1 })
  syncBuiltinESMExports()

  const engine = new SessionImportEngine()
  try {
    const res = await engine.scan({ dshHome, homeDir, env: {}, customDir: dir, useWorker: false })
    if (res.items.length !== expectedCount) {
      throw new Error(`Syscall 500 scan count mismatch: expected ${expectedCount}, got ${res.items.length}`)
    }
    return { items: res.items.length, openCalls, realpathCalls, lstatCalls }
  } finally {
    await engine.dispose()
    originals.forEach((fn) => fn())
    syncBuiltinESMExports()
  }
}

async function benchWorkerScan(dir, dshHome, homeDir, runs = 5, expectedCount) {
  const engine = new SessionImportEngine()
  const coldTimes = []
  const warmTimes = []
  const coldCounts = []
  const warmCounts = []
  let maxElDelayMs = 0
  let peakRssBytes = process.memoryUsage().rss
  let items = 0

  try {
    // Measure realistic cold scans with cache cleared between runs and immediate warm cache hits.
    for (let r = 0; r < runs; r += 1) {
      engine.clearCache()
      const h = monitorEventLoopDelay({ resolution: 1 })
      h.enable()
      const t0 = performance.now()
      const res = await engine.scan({ dshHome, homeDir, env: {}, customDir: dir, useWorker: true })
      const elapsed = performance.now() - t0
      h.disable()
      const delayMs = h.max / 1e6
      if (delayMs > maxElDelayMs) maxElDelayMs = delayMs
      const rssNow = process.memoryUsage().rss
      if (rssNow > peakRssBytes) peakRssBytes = rssNow
      coldTimes.push(elapsed)
      items = res.items.length
      coldCounts.push(items)
      if (expectedCount !== undefined && items !== expectedCount) {
        throw new Error(`Worker cold scan round ${r + 1}/${runs} count mismatch: expected ${expectedCount}, got ${items}`)
      }

      // Immediate warm cache hit
      const t1 = performance.now()
      const warmRes = await engine.scan({ dshHome, homeDir, env: {}, customDir: dir, useWorker: true })
      const warmElapsed = performance.now() - t1
      warmTimes.push(warmElapsed)
      warmCounts.push(warmRes.items.length)
      if (expectedCount !== undefined && warmRes.items.length !== expectedCount) {
        throw new Error(`Worker warm scan round ${r + 1}/${runs} count mismatch: expected ${expectedCount}, got ${warmRes.items.length}`)
      }
      if (res.items.length !== warmRes.items.length) {
        throw new Error(`Count mismatch round ${r + 1}/${runs}: cold=${res.items.length} warm=${warmRes.items.length}`)
      }
    }
    return {
      items,
      coldCounts,
      warmCounts,
      coldP50Ms: Number(median(coldTimes).toFixed(2)),
      coldAllMs: coldTimes.map((v) => Number(v.toFixed(1))),
      warmP50Ms: Number(median(warmTimes).toFixed(2)),
      warmAllMs: warmTimes.map((v) => Number(v.toFixed(1))),
      maxEventLoopDelayMs: Number(maxElDelayMs.toFixed(2)),
      peakRssMiB: mib(peakRssBytes),
    }
  } finally {
    await engine.dispose()
  }
}

function measureIsolatedColdScan(dir, dshHome, homeDir, runs = 3, expectedCount) {
  const snippet = `
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { SessionImportEngine } from './plugins/session-import/src/index.ts'
let peak = process.memoryUsage().rss
const timer = setInterval(() => {
  const cur = process.memoryUsage().rss
  if (cur > peak) peak = cur
}, 10)
timer.unref()
const eng = new SessionImportEngine()
const h = monitorEventLoopDelay({ resolution: 1 })
h.enable()
const t0 = performance.now()
const res = await eng.scan({ dshHome: ${JSON.stringify(dshHome)}, homeDir: ${JSON.stringify(homeDir)}, env: {}, customDir: ${JSON.stringify(dir)}, useWorker: true })
const elapsedMs = performance.now() - t0
h.disable()
const after = process.memoryUsage().rss
if (after > peak) peak = after
clearInterval(timer)
await eng.dispose()
console.log(JSON.stringify({
  items: res.items.length,
  elapsedMs: Number(elapsedMs.toFixed(2)),
  maxEventLoopDelayMs: Number((h.max / 1e6).toFixed(2)),
  peakRssMiB: Number((peak / 1048576).toFixed(2)),
}))
`
  const times = []
  const allCounts = []
  let maxEl = 0
  let maxRss = 0
  let items = 0
  for (let i = 0; i < runs; i += 1) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', snippet], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    const parsed = JSON.parse(out.trim())
    items = parsed.items
    allCounts.push(items)
    if (expectedCount !== undefined && items !== expectedCount) {
      throw new Error(`Isolated cold scan round ${i + 1}/${runs} count mismatch: expected ${expectedCount}, got ${items}`)
    }
    times.push(parsed.elapsedMs)
    if (parsed.maxEventLoopDelayMs > maxEl) maxEl = parsed.maxEventLoopDelayMs
    if (parsed.peakRssMiB > maxRss) maxRss = parsed.peakRssMiB
  }
  return {
    items,
    allCounts,
    p50Ms: Number(median(times).toFixed(2)),
    allMs: times,
    maxEventLoopDelayMs: Number(maxEl.toFixed(2)),
    peakRssMiB: Number(maxRss.toFixed(2)),
  }
}

async function benchPromptStash16MiBRealGoHelper(root, runs = 5) {
  const stashRoot = join(root, 'stash-bench-root')
  const stashSubdir = join(stashRoot, 'prompt-stash')
  await mkdir(stashSubdir, { recursive: true })
  const payload = randomBytes(16 * 1024 * 1024)
  await writeFile(join(stashSubdir, 'blob16m.bin'), payload)

  // Compile the real Go `dsh-sora` binary with `os.OpenRoot` `--internal-rootfs-helper`
  const helperBin = join(root, process.platform === 'win32' ? 'dsh-sora-bench.exe' : 'dsh-sora-bench')
  execFileSync('go', ['build', '-o', helperBin, './cmd/dsh-sora'], {
    cwd: process.cwd(),
    stdio: 'pipe',
    env: { ...process.env, CGO_ENABLED: '0' },
  })

  const snippet = `
import { performance } from 'node:perf_hooks'
import { RootFSHelperClient } from './plugins/prompt-stash/src/rootfs-client.ts'
const client = new RootFSHelperClient(${JSON.stringify(helperBin)}, ${JSON.stringify(stashRoot)}, 'prompt-stash')
try {
  await client.ping()
  const rssBefore = process.memoryUsage().rss
  let peak = rssBefore
  const timer = setInterval(() => { const r = process.memoryUsage().rss; if (r > peak) peak = r }, 5)
  timer.unref()
  const allMs = []
  for (let i = 0; i < ${runs}; i += 1) {
    const t0 = performance.now()
    const buf = await client.read('blob16m.bin', 16 * 1024 * 1024)
    const elapsedMs = performance.now() - t0
    if (!buf || buf.length !== 16 * 1024 * 1024) throw new Error('Unexpected size')
    allMs.push(Number(elapsedMs.toFixed(2)))
  }
  clearInterval(timer)
  const rssAfter = process.memoryUsage().rss
  if (rssAfter > peak) peak = rssAfter
  console.log(JSON.stringify({
    runs: ${runs},
    allMs,
    rssBeforeMiB: Number((rssBefore / 1048576).toFixed(2)),
    rssPeakMiB: Number((peak / 1048576).toFixed(2)),
  }))
} finally {
  await client.close()
}
`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', snippet], {
    cwd: process.cwd(),
    encoding: 'utf8',
  })
  const parsed = JSON.parse(out.trim())
  const p50Ms = Number(median(parsed.allMs).toFixed(2))
  return {
    helper: 'go-os-openroot',
    runs: parsed.runs,
    p50Ms,
    allMs: parsed.allMs,
    targetMs: 120,
    pass: p50Ms <= 120,
    rssBeforeMiB: parsed.rssBeforeMiB,
    rssPeakMiB: parsed.rssPeakMiB,
  }
}

async function benchImportedOpenCodeRescan(ocDir, dbPath, homeDir, root, expectedCount = 500) {
  const ocDshHome = join(root, 'opencode-imported-dsh-home')
  await mkdir(ocDshHome, { recursive: true })
  const engine = new SessionImportEngine()
  try {
    const first = await engine.scan({
      dshHome: ocDshHome,
      homeDir,
      env: {},
      sources: ['opencode'],
      customDir: ocDir,
      useWorker: true,
    })
    if (first.items.length !== expectedCount || first.countsBySource.opencode !== expectedCount) {
      throw new Error(
        `OpenCode pre-import scan count mismatch: expected ${expectedCount}, got items=${first.items.length} opencode=${first.countsBySource.opencode}`,
      )
    }
    const imp = await engine.importSessions({ dshHome: ocDshHome, scanId: first.scanId })
    if (imp.summary.imported !== expectedCount) {
      throw new Error(`Expected ${expectedCount} imported OpenCode sessions, got ${imp.summary.imported}`)
    }

    // Mutate 1 row's time_updated in the 500-session OpenCode DB and rescan with event-loop monitoring
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare('UPDATE session SET time_updated = time_updated + 5000 WHERE id = ?').run('oc-bench-0')
    } finally {
      db.close()
    }

    const h = monitorEventLoopDelay({ resolution: 1 })
    h.enable()
    const t0 = performance.now()
    const rescan = await engine.scan({
      dshHome: ocDshHome,
      homeDir,
      env: {},
      sources: ['opencode'],
      customDir: ocDir,
      useWorker: true,
    })
    const elapsedMs = performance.now() - t0
    h.disable()
    if (
      rescan.items.length !== expectedCount
      || rescan.countsBySource.opencode !== expectedCount
      || rescan.countsByStatus.imported !== expectedCount
    ) {
      throw new Error(
        `OpenCode imported rescan count mismatch: expected ${expectedCount}, got items=${rescan.items.length} opencode=${rescan.countsBySource.opencode} imported=${rescan.countsByStatus.imported}`,
      )
    }
    const maxElDelayMs = Number((h.max / 1e6).toFixed(2))
    return {
      sessions: rescan.items.length,
      initialScanCount: first.items.length,
      importedCount: imp.summary.imported,
      rescanAllCounts: [rescan.items.length],
      importedStatusCount: rescan.countsByStatus.imported,
      rescanMs: Number(elapsedMs.toFixed(2)),
      maxEventLoopDelayMs: maxElDelayMs,
      elDelayTargetMs: 25,
      pass: maxElDelayMs <= 25 && rescan.items.length === expectedCount && rescan.countsByStatus.imported === expectedCount,
    }
  } finally {
    await engine.dispose()
  }
}

async function benchAppColdStart(appPath, scratchRoot) {
  const resourcesDir = join(appPath, 'Contents', 'Resources', 'runtime')
  const nodeBin = join(resourcesDir, 'node', 'node')
  const dshEntry = join(resourcesDir, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const cordisBase = join(resourcesDir, 'cordis.base-clean.yml')
  const dshHome = join(scratchRoot, 'cold-start-dsh-home')
  await mkdir(dshHome, { recursive: true })

  if (!existsSync(nodeBin)) {
    throw new Error(`Bundled node not found at ${nodeBin}`)
  }
  if (!existsSync(dshEntry)) {
    throw new Error(`Bundled DSH entrypoint not found at ${dshEntry}`)
  }

  const port = 39000 + Math.floor(Math.random() * 1000)
  const args = [dshEntry, '--profile', 'web']
  if (existsSync(cordisBase)) args.push('--patch', cordisBase)
  args.push('--no-open', '--host', '127.0.0.1', '--port', String(port))

  const tLaunch = performance.now()
  const child = spawn(nodeBin, args, {
    cwd: join(resourcesDir, 'dsh'),
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let token = ''
  let listeningStdoutMs = -1
  let httpReadyMs = -1
  let firstScreenMs = -1

  const onChunk = (buf) => {
    const text = buf.toString('utf8')
    const m = /token=([A-Za-z0-9._~-]+)/.exec(text)
    if (m && !token) {
      token = m[1]
      listeningStdoutMs = performance.now() - tLaunch
    }
  }
  child.stdout?.on('data', onChunk)
  child.stderr?.on('data', onChunk)

  try {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      try {
        const url = token
          ? `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
          : `http://127.0.0.1:${port}/`
        const resp = await fetch(url)
        if (resp.status >= 200 && resp.status < 500) {
          if (httpReadyMs < 0) httpReadyMs = performance.now() - tLaunch
          const html = await resp.text()
          if (html.length > 0 && token) {
            firstScreenMs = performance.now() - tLaunch
            break
          }
        }
      } catch {
        // Not listening yet
      }
      await new Promise((r) => setTimeout(r, 25))
    }
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => {
      child.once('exit', () => r())
      setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        r()
      }, 3000)
    })
  }

  return {
    appPath,
    nodeBootToListeningMs: Number(listeningStdoutMs.toFixed(1)),
    httpReadyMs: Number(httpReadyMs.toFixed(1)),
    firstScreenHtmlMs: Number(firstScreenMs.toFixed(1)),
  }
}

async function main() {
  const args = process.argv.slice(2)
  const appIdx = args.indexOf('--app-path')
  const appPath = appIdx >= 0 ? resolve(args[appIdx + 1]) : undefined

  const root = await mkdtemp(join(tmpdir(), 'dsh-sora-v024-bench-'))
  try {
    const homeDir = join(root, 'home')
    const dshHome = join(root, 'dsh-home')
    await mkdir(homeDir, { recursive: true })
    await mkdir(dshHome, { recursive: true })

    // 1. 500 sessions dataset (true fresh-process cold scan + syscalls + warm cache)
    const dir500 = join(root, 'codex-500')
    await createCodexDataset(dir500, 500, 10)
    const syscalls500 = await benchSyscalls500(dir500, dshHome, homeDir, 500)
    const cold500 = measureIsolatedColdScan(dir500, dshHome, homeDir, 3, 500)
    const worker500 = await benchWorkerScan(dir500, dshHome, homeDir, 5, 500)

    // 2. 2,000 sessions dataset (true fresh-process cold scan + RSS + 5-run warm cache & event loop delay)
    const dir2000 = join(root, 'codex-2000')
    await createCodexDataset(dir2000, 2000, 10)
    const cold2000 = measureIsolatedColdScan(dir2000, dshHome, homeDir, 3, 2000)
    const worker2000 = await benchWorkerScan(dir2000, dshHome, homeDir, 5, 2000)

    // 3. OpenCode SQLite 500 sessions / 5,000 messages / 5,000 parts (unindexed)
    const ocDir = join(root, 'opencode-500')
    await mkdir(ocDir, { recursive: true })
    const ocDbPath = join(ocDir, 'opencode.db')
    await createOpenCodeDb(ocDbPath, 500, 10)
    const ocEngine = new SessionImportEngine()
    const ocTimes = []
    const ocCounts = []
    let ocCount = 0
    try {
      for (let i = 0; i < 5; i += 1) {
        ocEngine.clearCache()
        const t0 = performance.now()
        const r = await ocEngine.scan({ dshHome, homeDir, env: {}, sources: ['opencode'], customDir: ocDir, useWorker: true })
        ocTimes.push(performance.now() - t0)
        ocCount = r.countsBySource.opencode
        ocCounts.push(ocCount)
        if (r.items.length !== 500 || ocCount !== 500) {
          throw new Error(`OpenCode scan round ${i + 1}/5 count mismatch: expected 500, got items=${r.items.length} opencode=${ocCount}`)
        }
      }
    } finally {
      await ocEngine.dispose()
    }

    // 3b. Already-imported 500-session OpenCode DB rescan after mutating 1 row (I2/M3 gate <= 25ms EL delay)
    const ocImportedRescan = await benchImportedOpenCodeRescan(ocDir, ocDbPath, homeDir, root, 500)

    // 4. Prompt Stash 16 MiB attachment read via REAL Go os.OpenRoot helper (5 rounds, gate <= 120ms)
    const stash16m = await benchPromptStash16MiBRealGoHelper(root, 5)

    // 5. Optional packaged app cold-start baseline
    const coldStart = appPath ? await benchAppColdStart(appPath, root) : undefined

    const maxElDelay2000 = Math.max(cold2000.maxEventLoopDelayMs, worker2000.maxEventLoopDelayMs)

    const report = {
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      scan500: {
        sessions: syscalls500.items,
        isolatedColdP50Ms: cold500.p50Ms,
        isolatedColdAllMs: cold500.allMs,
        isolatedColdAllCounts: cold500.allCounts,
        warmWorkerColdP50Ms: worker500.coldP50Ms,
        warmWorkerColdAllCounts: worker500.coldCounts,
        warmAllCounts: worker500.warmCounts,
        p50Ms: cold500.p50Ms,
        targetMs: 250,
        pass:
          syscalls500.items === 500
          && cold500.allCounts.every((c) => c === 500)
          && worker500.coldCounts.every((c) => c === 500)
          && worker500.warmCounts.every((c) => c === 500)
          && cold500.p50Ms <= 250,
        openCalls: syscalls500.openCalls,
        realpathCalls: syscalls500.realpathCalls,
        lstatCalls: syscalls500.lstatCalls,
        warmP50Ms: worker500.warmP50Ms,
        maxEventLoopDelayMs: Math.max(cold500.maxEventLoopDelayMs, worker500.maxEventLoopDelayMs),
        peakRssMiB: cold500.peakRssMiB,
      },
      scan2000: {
        sessions: cold2000.items,
        isolatedColdP50Ms: cold2000.p50Ms,
        isolatedColdAllMs: cold2000.allMs,
        isolatedColdAllCounts: cold2000.allCounts,
        warmWorkerColdP50Ms: worker2000.coldP50Ms,
        warmWorkerColdAllCounts: worker2000.coldCounts,
        warmAllCounts: worker2000.warmCounts,
        coldP50Ms: cold2000.p50Ms,
        coldTargetMs: 900,
        coldPass: cold2000.allCounts.every((c) => c === 2000) && cold2000.p50Ms <= 900,
        warmP50Ms: worker2000.warmP50Ms,
        warmTargetMs: 300,
        warmPass:
          worker2000.coldCounts.every((c) => c === 2000)
          && worker2000.warmCounts.every((c) => c === 2000)
          && worker2000.warmP50Ms <= 300,
        maxEventLoopDelayMs: maxElDelay2000,
        elDelayTargetMs: 25,
        elDelayPass: maxElDelay2000 <= 25,
        peakRssMiB: cold2000.peakRssMiB,
        rssTargetMiB: 220,
        rssPass: cold2000.peakRssMiB <= 220,
      },
      sqliteOpenCode500: {
        sessions: ocCount,
        allCounts: ocCounts,
        messages: 5000,
        parts: 5000,
        p50Ms: Number(median(ocTimes).toFixed(2)),
        allMs: ocTimes.map((v) => Number(v.toFixed(1))),
      },
      sqliteOpenCode500ImportedRescan: ocImportedRescan,
      promptStash16MiB: stash16m,
      ...(coldStart ? { coldStart } : {}),
    }

    console.log(JSON.stringify(report, null, 2))

    if (
      !report.scan500.pass
      || !report.scan2000.coldPass
      || !report.scan2000.warmPass
      || !report.scan2000.elDelayPass
      || !report.scan2000.rssPass
      || !report.sqliteOpenCode500ImportedRescan.pass
      || !report.promptStash16MiB.pass
    ) {
      process.exitCode = 1
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

await main()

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

async function benchSyscalls500(dir, dshHome, homeDir) {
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
    return { items: res.items.length, openCalls, realpathCalls, lstatCalls }
  } finally {
    await engine.dispose()
    originals.forEach((fn) => fn())
    syncBuiltinESMExports()
  }
}

async function benchWorkerScan(dir, dshHome, homeDir, runs = 5) {
  const engine = new SessionImportEngine()
  const coldTimes = []
  const warmTimes = []
  let maxElDelayMs = 0
  let peakRssBytes = process.memoryUsage().rss

  try {
    // Prime worker startup once outside timed cold scans? No — measure realistic cold scans with cache cleared between runs
    // and also measure warm cache hits!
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

      // Immediate warm cache hit
      const t1 = performance.now()
      const warmRes = await engine.scan({ dshHome, homeDir, env: {}, customDir: dir, useWorker: true })
      const warmElapsed = performance.now() - t1
      warmTimes.push(warmElapsed)
      if (res.items.length !== warmRes.items.length) {
        throw new Error(`Count mismatch cold=${res.items.length} warm=${warmRes.items.length}`)
      }
    }
    return {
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

function measureIsolatedFirstScanRss(dir, dshHome, homeDir) {
  const snippet = `
import { SessionImportEngine } from './plugins/session-import/src/index.ts'
let peak = process.memoryUsage().rss
const timer = setInterval(() => {
  const cur = process.memoryUsage().rss
  if (cur > peak) peak = cur
}, 10)
timer.unref()
const eng = new SessionImportEngine()
const res = await eng.scan({ dshHome: ${JSON.stringify(dshHome)}, homeDir: ${JSON.stringify(homeDir)}, env: {}, customDir: ${JSON.stringify(dir)}, useWorker: true })
const after = process.memoryUsage().rss
if (after > peak) peak = after
clearInterval(timer)
await eng.dispose()
console.log(JSON.stringify({ items: res.items.length, peakRssMiB: Number((peak / 1048576).toFixed(2)) }))
`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', snippet], {
    cwd: process.cwd(),
    encoding: 'utf8',
  })
  return JSON.parse(out.trim())
}

async function benchPromptStash16MiB(root) {
  const stashDir = join(root, 'stash-bench')
  await mkdir(stashDir, { recursive: true })
  const payload = randomBytes(16 * 1024 * 1024)
  await writeFile(join(stashDir, 'blob16m.bin'), payload)

  // Spawn lightweight Node echo helper implementing the exact rootfs NDJSON framing protocol
  const helperScript = join(root, 'rootfs-bench-helper.mjs')
  await writeFile(
    helperScript,
    `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import readline from 'node:readline'
const root = process.argv[process.argv.indexOf('--root') + 1]
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const req = JSON.parse(line)
  if (req.op === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, pong: true }) + '\\n')
  } else if (req.op === 'read') {
    const buf = readFileSync(join(root, req.relPath))
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, exists: true, dataBase64: buf.toString('base64') }) + '\\n')
  }
})
`,
    { mode: 0o755 },
  )

  const snippet = `
import { performance } from 'node:perf_hooks'
import { RootFSHelperClient } from './plugins/prompt-stash/src/rootfs-client.ts'
const client = new RootFSHelperClient(${JSON.stringify(helperScript)}, ${JSON.stringify(stashDir)}, 'prompt-stash')
try {
  await client.ping()
  const rssBefore = process.memoryUsage().rss
  let peak = rssBefore
  const timer = setInterval(() => { const r = process.memoryUsage().rss; if (r > peak) peak = r }, 5)
  timer.unref()
  const t0 = performance.now()
  const buf = await client.read('blob16m.bin', 16 * 1024 * 1024)
  const elapsedMs = performance.now() - t0
  clearInterval(timer)
  const rssAfter = process.memoryUsage().rss
  if (rssAfter > peak) peak = rssAfter
  if (!buf || buf.length !== 16 * 1024 * 1024) throw new Error('Unexpected size')
  console.log(JSON.stringify({
    elapsedMs: Number(elapsedMs.toFixed(2)),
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
  return JSON.parse(out.trim())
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

    // 1. 500 sessions dataset
    const dir500 = join(root, 'codex-500')
    await createCodexDataset(dir500, 500, 10)
    const syscalls500 = await benchSyscalls500(dir500, dshHome, homeDir)
    const worker500 = await benchWorkerScan(dir500, dshHome, homeDir, 5)

    // 2. 2,000 sessions dataset (isolated fresh-process RSS + 5-run cold/warm p50 & event loop delay)
    const dir2000 = join(root, 'codex-2000')
    await createCodexDataset(dir2000, 2000, 10)
    const isolated2000 = measureIsolatedFirstScanRss(dir2000, dshHome, homeDir)
    const worker2000 = await benchWorkerScan(dir2000, dshHome, homeDir, 5)

    // 3. OpenCode SQLite 500 sessions / 5,000 messages / 5,000 parts (unindexed)
    const ocDir = join(root, 'opencode-500')
    await mkdir(ocDir, { recursive: true })
    await createOpenCodeDb(join(ocDir, 'opencode.db'), 500, 10)
    const ocEngine = new SessionImportEngine()
    const ocTimes = []
    let ocCount = 0
    try {
      for (let i = 0; i < 5; i += 1) {
        ocEngine.clearCache()
        const t0 = performance.now()
        const r = await ocEngine.scan({ dshHome, homeDir, env: {}, sources: ['opencode'], customDir: ocDir, useWorker: true })
        ocTimes.push(performance.now() - t0)
        ocCount = r.countsBySource.opencode
      }
    } finally {
      await ocEngine.dispose()
    }

    // 4. Prompt Stash 16 MiB attachment read
    const stash16m = await benchPromptStash16MiB(root)

    // 5. Optional packaged app cold-start baseline
    const coldStart = appPath ? await benchAppColdStart(appPath, root) : undefined

    const report = {
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      scan500: {
        sessions: syscalls500.items,
        p50Ms: worker500.coldP50Ms,
        targetMs: 250,
        pass: worker500.coldP50Ms <= 250,
        openCalls: syscalls500.openCalls,
        realpathCalls: syscalls500.realpathCalls,
        lstatCalls: syscalls500.lstatCalls,
        warmP50Ms: worker500.warmP50Ms,
        maxEventLoopDelayMs: worker500.maxEventLoopDelayMs,
        peakRssMiB: worker500.peakRssMiB,
      },
      scan2000: {
        sessions: 2000,
        coldP50Ms: worker2000.coldP50Ms,
        coldTargetMs: 900,
        coldPass: worker2000.coldP50Ms <= 900,
        warmP50Ms: worker2000.warmP50Ms,
        warmTargetMs: 300,
        warmPass: worker2000.warmP50Ms <= 300,
        maxEventLoopDelayMs: worker2000.maxEventLoopDelayMs,
        elDelayTargetMs: 25,
        elDelayPass: worker2000.maxEventLoopDelayMs <= 25,
        peakRssMiB: isolated2000.peakRssMiB,
        rssTargetMiB: 220,
        rssPass: isolated2000.peakRssMiB <= 220,
      },
      sqliteOpenCode500: {
        sessions: ocCount,
        messages: 5000,
        parts: 5000,
        p50Ms: Number(median(ocTimes).toFixed(2)),
        allMs: ocTimes.map((v) => Number(v.toFixed(1))),
      },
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
    ) {
      process.exitCode = 1
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

await main()

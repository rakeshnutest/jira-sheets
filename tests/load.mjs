/**
 * Load harness — measures what one Chia process actually sustains, so the
 * capacity claim is arithmetic, not hope. Zero dependencies (node:http with
 * keep-alive agents).
 *
 *   npm run load                # defaults: 300-row dataset, 50/200/500 conns
 *   node --experimental-strip-types tests/load.mjs --rows 1000 --conns 800
 *
 * Scenarios:
 *   reads  — round-robin over the hot endpoints (board, rows, gantt, bootstrap)
 *   mixed  — 95% reads / 5% writes (comments, commit toggles, cell patches)
 *
 * Not part of `npm test` (it is a benchmark, not a correctness check).
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'

const arg = (name, dflt) => {
  const i = process.argv.indexOf('--' + name)
  return i > -1 ? Number(process.argv[i + 1]) : dflt
}
const TARGET_ROWS = arg('rows', 150)
const CONN_LEVELS = process.argv.includes('--conns')
  ? [arg('conns', 500)]
  : [50, 200, 500]
const DURATION_MS = arg('seconds', 8) * 1000

const PORT = 9960 + (process.pid % 30)
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'chia-load-'))

/* ---------------- tiny HTTP client with keep-alive ---------------- */

function makeAgent(sockets) {
  return new http.Agent({ keepAlive: true, maxSockets: sockets })
}

function req(agent, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body)
    const r = http.request(BASE + path, {
      method, agent,
      // A lost response must fail the request, never hang the harness.
      timeout: 15_000,
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }))
    })
    r.on('timeout', () => r.destroy(new Error('request timeout')))
    r.on('error', reject)
    if (data) r.write(data)
    r.end()
  })
}

/** Seed-time wrapper: one retry, then rethrow — a flaky socket must not kill the build. */
async function reqRetry(agent, method, path, body) {
  try { return await req(agent, method, path, body) }
  catch { return req(agent, method, path, body) }
}

/* ---------------- boot + seed ---------------- */

async function boot() {
  const server = spawn(process.execPath,
    ['--no-warnings=ExperimentalWarning', '--experimental-strip-types', 'src/server/index.ts'],
    {
      env: { ...process.env, PORT: String(PORT), JIRASHEETS_DATA_DIR: dataDir, JIRASHEETS_ADMIN_PASSWORD: '', NODE_ENV: 'production', LOG_LEVEL: 'warn' },
      stdio: ['ignore', 'ignore', 'inherit'],
    })
  const agent = makeAgent(4)
  const deadline = Date.now() + 30_000
  for (;;) {
    try { if ((await req(agent, 'GET', '/healthz')).status === 200) break } catch { /* booting */ }
    if (Date.now() > deadline) throw new Error('server did not boot')
    await new Promise(r => setTimeout(r, 200))
  }
  await req(agent, 'POST', '/api/setup/skip')
  return server
}

async function seed(agent) {
  // Grow the demo workbook toward TARGET_ROWS. Row creation triggers a full
  // workbook recompute by design (interactive edits want it), which makes
  // bulk seeding O(n^2) — so the seed builds sheets CONCURRENTLY and keeps
  // the dataset at "several real epics" size rather than thousands of rows.
  const boot = JSON.parse((await req(agent, 'GET', '/api/app/bootstrap')).body)
  let total = 0
  for (const s of boot.sheets) total += JSON.parse((await req(agent, 'GET', `/api/sheets/${s.id}/rows`)).body).rows.length
  const need = Math.max(0, TARGET_ROWS - total)
  const perSheet = 26                       // 2 feats × 12 tasks + feats
  const sheetsToMake = Math.ceil(need / perSheet)
  const buildSheet = async (epoch) => {
    const mk = await reqRetry(agent, 'POST', '/api/sheets', { name: `Load epic ${epoch}` })
    const sheetId = JSON.parse(mk.body).sheetId
    const epicRow = JSON.parse((await req(agent, 'GET', `/api/sheets/${sheetId}/rows`)).body).rows[0]
    let made = 0
    for (let f = 0; f < 2; f++) {
      const feat = JSON.parse((await reqRetry(agent, 'POST', '/api/rows',
        { sheetId, parentRowId: epicRow.id, level: 'feat', summary: `F${epoch}.${f}` })).body)
      const featId = feat.row?.id ?? feat.id ?? feat.rowId
      made++
      for (let t = 0; t < 12; t++) {
        const task = JSON.parse((await reqRetry(agent, 'POST', '/api/rows',
          { sheetId, parentRowId: featId, level: 'task', summary: `T${epoch}.${f}.${t}` })).body)
        const taskId = task.row?.id ?? task.id ?? task.rowId
        await reqRetry(agent, 'POST', `/api/rows/${taskId}/commit`, { committed: true })
        made++
      }
    }
    return made
  }
  // four concurrent builders — enough parallelism without thundering the WAL
  let epoch = 0
  while (epoch < sheetsToMake) {
    const batch = []
    for (let i = 0; i < 4 && epoch < sheetsToMake; i++) batch.push(buildSheet(++epoch))
    for (const n of await Promise.all(batch)) total += n
    console.error(`[load] seeded batch — ${total} rows`)
  }
  const sheets = JSON.parse((await req(agent, 'GET', '/api/app/bootstrap')).body).sheets
  return { sheets, total }
}

/* ---------------- the measurement loop ---------------- */

async function run(label, conns, mix, sheets) {
  const agent = makeAgent(conns)
  const lat = []
  let done = 0, errors = 0, writes = 0
  const taskIds = []
  for (const s of sheets.slice(0, 3)) {
    const rows = JSON.parse((await req(agent, 'GET', `/api/sheets/${s.id}/rows`)).body).rows
    for (const r of rows) if (r.level === 'task') taskIds.push(r.id)
  }
  const READS = [
    () => ['GET', '/api/board'],
    () => ['GET', `/api/sheets/${sheets[done % sheets.length].id}/rows`],
    () => ['GET', '/api/gantt?scope=global&pull=feat'],
    () => ['GET', '/api/app/bootstrap'],
  ]
  const WRITES = [
    (i) => ['POST', `/api/rows/${taskIds[i % taskIds.length]}/comments`, { body: `load ${i}` }],
    (i) => ['POST', `/api/rows/${taskIds[i % taskIds.length]}/commit`, { committed: i % 2 === 0 }],
    (i) => ['PATCH', '/api/cells', { rowId: taskIds[i % taskIds.length], key: 'priority', value: { value: 'High' } }],
  ]
  const stopAt = Date.now() + DURATION_MS
  let seq = 0
  const worker = async () => {
    while (Date.now() < stopAt) {
      const i = seq++
      const isWrite = mix && i % 20 === 0           // 5% writes in mixed mode
      const [method, path, body] = isWrite ? WRITES[i % WRITES.length](i) : READS[i % READS.length]()
      const t0 = process.hrtime.bigint()
      try {
        const res = await req(agent, method, path, body)
        if (res.status >= 400) errors++
        else { done++; if (isWrite) writes++ }
        lat.push(Number(process.hrtime.bigint() - t0) / 1e6)
      } catch { errors++ }
    }
  }
  await Promise.all(Array.from({ length: conns }, worker))
  agent.destroy()
  lat.sort((a, b) => a - b)
  const pct = (p) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))]?.toFixed(1)
  const rps = Math.round(done / (DURATION_MS / 1000))
  console.log(`${label.padEnd(22)} conns=${String(conns).padStart(3)}  rps=${String(rps).padStart(6)}  p50=${pct(0.5)}ms  p95=${pct(0.95)}ms  p99=${pct(0.99)}ms  errors=${errors}${mix ? `  writes=${writes}` : ''}`)
  return { rps, p99: Number(pct(0.99)), errors }
}

/* ---------------- main ---------------- */

// Watchdog: a benchmark that cannot finish must say so loudly, not hang.
const watchdog = setTimeout(() => {
  console.error('WATCHDOG: still not done after 240s — aborting')
  process.exit(2)
}, 240_000)
watchdog.unref?.()

const progress = (m) => console.error(`[load] ${m}`)

const server = await boot()
progress('server up')
try {
  const agent = makeAgent(8)
  const { sheets, total } = await seed(agent)
  agent.destroy()
  console.log(`dataset: ${total} rows across ${sheets.length} sheets · ${DURATION_MS / 1000}s per scenario\n`)
  const results = []
  for (const conns of CONN_LEVELS) {
    progress(`scenario reads @ ${conns}`)
    results.push(await run('reads (hot endpoints)', conns, false, sheets))
    progress(`scenario mixed @ ${conns}`)
    results.push(await run('mixed (95r/5w)', conns, true, sheets))
  }
  const worst = results.reduce((a, b) => (b.errors > a.errors ? b : a))
  const minRps = Math.min(...results.map(r => r.rps))
  console.log(`\nfloor: ${minRps} req/s · worst-case errors: ${worst.errors}`)
  console.log('capacity math: 5000 users, 10% concurrently active, one view refresh every 10s')
  console.log(`  → ~50 req/s sustained; measured floor gives ${(minRps / 50).toFixed(0)}× headroom`)
  process.exit(0)
} finally {
  server.kill('SIGTERM')
  rmSync(dataDir, { recursive: true, force: true })
}

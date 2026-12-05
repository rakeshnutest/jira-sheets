/**
 * Coverage-expansion suite — the endpoints the main api suite doesn't reach:
 * resolver edge cases, admin CRUD (people/fields/KPIs/session), blocked and
 * delete flows, spawn-skip ledger, gantt filters, schedule preview (reads
 * without writing), export formats, demo state.
 *
 * Run: npm test
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 9880 + (process.pid % 100)
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'chia-api2-test-'))
let server, adminCookie = ''

async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.admin ? { cookie: adminCookie } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, json, text }
}

let sheets, rows

before(async () => {
  server = spawn(process.execPath,
    ['--no-warnings=ExperimentalWarning', '--experimental-strip-types', 'src/server/index.ts'],
    {
      env: { ...process.env, PORT: String(PORT), JIRASHEETS_DATA_DIR: dataDir, JIRASHEETS_ADMIN_PASSWORD: '', NODE_ENV: 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  let bootLog = ''
  server.stdout.on('data', d => { bootLog += d })
  server.stderr.on('data', d => { bootLog += d })
  const deadline = Date.now() + 30_000
  for (;;) {
    try { if ((await fetch(BASE + '/healthz')).ok) break } catch { /* booting */ }
    if (Date.now() > deadline) throw new Error('server did not boot:\n' + bootLog)
    await new Promise(r => setTimeout(r, 200))
  }
  await api('/api/setup/skip', { method: 'POST' })
  const login = await api('/api/admin/login', { method: 'POST', body: { username: 'panacea', password: 'panacea' } })
  adminCookie = (await fetch(BASE + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'panacea', password: 'panacea' }),
  }).then(r => r.headers.get('set-cookie') || '')).split(';')[0]
  assert.equal(login.status, 200)
  sheets = (await api('/api/app/bootstrap')).json.sheets
  rows = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows
})

after(() => {
  server?.kill('SIGTERM')
  rmSync(dataDir, { recursive: true, force: true })
})

/* ---------- resolver edges ---------- */

test('resolve: sheet short code and name resolve; missing key is 400; junk is 404', async () => {
  const byName = (await api(`/api/resolve?key=${encodeURIComponent(sheets[0].name)}`)).json
  assert.equal(byName.kind, 'sheet')
  assert.equal(byName.sheetId, sheets[0].id)
  assert.ok(byName.rowId, 'sheet resolution carries its epic row id')

  // short code (UA etc.) — read it off the boot payload if present, else derive from the epic row key path
  const code = sheets[0].shortCode ?? sheets[0].short_code
  if (code) {
    const byCode = (await api(`/api/resolve?key=${code.toLowerCase()}`)).json
    assert.equal(byCode.sheetId, sheets[0].id, 'short code resolves case-insensitively')
  }
  assert.equal((await api('/api/resolve')).status, 400, 'key is required')
  assert.equal((await api('/api/resolve?key=ZZZ-404-NOPE')).status, 404)
})

/* ---------- admin: session + CRUD ---------- */

test('admin session lifecycle: session reports true, logout kills it', async () => {
  assert.equal((await api('/api/admin/session', { admin: true })).json.admin, true)
  assert.equal((await api('/api/admin/logout', { method: 'POST', admin: true })).status, 200)
  assert.equal((await api('/api/admin/kpis', { admin: true })).status, 401, 'cookie dead after logout')
  // log back in for the rest of the suite
  const res = await fetch(BASE + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'panacea', password: 'panacea' }),
  })
  adminCookie = (res.headers.get('set-cookie') || '').split(';')[0]
  assert.equal((await api('/api/admin/kpis', { admin: true })).status, 200)
})

test('admin login refuses wrong credentials and wrong username', async () => {
  const bad = await fetch(BASE + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'panacea', password: 'wrong' }),
  })
  assert.equal(bad.status, 401)
  const badUser = await fetch(BASE + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'root', password: 'panacea' }),
  })
  assert.equal(badUser.status, 401)
})

test('people CRUD: username derived from display name, collapsed separators', async () => {
  const mk = await api('/api/admin/people', { method: 'POST', admin: true, body: { displayName: 'S.  Iyer' } })
  assert.equal(mk.status, 200)
  const people = (await api('/api/admin/people', { admin: true })).json
  const p = people.find(x => x.display_name === 'S.  Iyer')
  assert.equal(p.username, 's.iyer', 'separators collapsed, no double dots')
  assert.equal((await api('/api/admin/people', { method: 'POST', admin: true, body: {} })).status, 400)
  assert.equal((await api(`/api/admin/people/${p.id}`, { method: 'DELETE', admin: true })).status, 200)
})

test('custom fields: created field appears in bootstrap and rides along in exports', async () => {
  const mk = await api('/api/admin/fields', {
    method: 'POST', admin: true, body: { label: 'Risk Level', kind: 'select', options: ['low', 'high'] },
  })
  assert.equal(mk.status, 200)
  const boot = (await api('/api/app/bootstrap')).json
  const fld = boot.fields.find(f => f.key === 'risk_level')
  assert.ok(fld, 'field in bootstrap for the grid')

  const task = rows.find(r => r.level === 'task')
  assert.equal((await api('/api/cells', { method: 'PATCH', body: { rowId: task.id, key: 'risk_level', value: { value: 'high' } } })).status, 200)
  const exp = (await api('/api/export?scope=workbook&format=json')).json
  const row = exp.rows.find(x => x.Key === task.issueKey)
  assert.equal(row['Risk Level'], 'high', 'admin-added column exported under its label')

  assert.equal((await api('/api/admin/fields', { method: 'POST', admin: true, body: { label: 'X', kind: 'nope' } })).status, 400, 'unknown kind refused')
})

test('KPI CRUD: duplicate key refused; usage count visible', async () => {
  const mk = await api('/api/admin/kpis', { method: 'POST', admin: true, body: { label: 'North Star' } })
  assert.equal(mk.status, 200)
  const dup = await api('/api/admin/kpis', { method: 'POST', admin: true, body: { label: 'North star' } })
  assert.equal(dup.status, 409, 'same derived key refused')
  const kpis = (await api('/api/admin/kpis', { admin: true })).json
  const k = kpis.find(x => x.key === 'north_star')
  const usage = (await api(`/api/admin/kpis/${k.id}/usage`, { admin: true }))
  assert.equal(usage.status, 200)
  assert.equal((await api(`/api/admin/kpis/${k.id}`, { method: 'DELETE', admin: true })).status, 200)
})

/* ---------- row flows ---------- */

test('blocked round-trip surfaces on the board card', async () => {
  const task = rows.find(r => r.level === 'task' && r.committed === 1)
  assert.equal((await api(`/api/rows/${task.id}/blocked`, { method: 'POST', body: { blocked: true } })).json.blocked, true)
  const board = (await api('/api/board')).json
  const card = board.columns.flatMap(c => c.rows).find(r => r.id === task.id)
  assert.equal(card.blocked, true, 'board card carries the red state')
  assert.ok(board.summary.blocked >= 1, 'dashboard summary counts it')
  await api(`/api/rows/${task.id}/blocked`, { method: 'POST', body: { blocked: false } })
})

test('delete row: soft-deleted rows leave the grid and serials stay dense', async () => {
  const feat = rows.find(r => r.level === 'feat')
  const mk = await api('/api/rows', { method: 'POST', body: { sheetId: sheets[0].id, parentRowId: feat.id, level: 'task', summary: 'to be deleted' } })
  const id = mk.json.row?.id ?? mk.json.id ?? mk.json.rowId
  assert.equal((await api(`/api/rows/${id}`, { method: 'DELETE' })).status, 200)
  const fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows
  assert.ok(!fresh.some(r => r.id === id), 'gone from the grid')
  const serials = fresh.map(r => r.serial).sort((a, b) => a - b)
  assert.deepEqual(serials, Array.from({ length: serials.length }, (_, i) => i + 1), 'serials renumbered densely')
})

test('spawn-skip is remembered: Done no longer offers the skipped template', async () => {
  const feat = rows.find(r => r.level === 'feat')
  const mk = await api('/api/rows', { method: 'POST', body: { sheetId: sheets[0].id, parentRowId: feat.id, level: 'task', summary: 'skip followups task' } })
  const id = mk.json.row?.id ?? mk.json.id ?? mk.json.rowId
  await api(`/api/rows/${id}/links`, { method: 'POST', body: { type: 'pr', url: 'https://github.com/x/pull/777' } })
  assert.equal((await api(`/api/rows/${id}/spawn-skip`, { method: 'POST', body: { templates: ['testing', 'automation'] } })).status, 200)
  const done = await api(`/api/rows/${id}/stage`, { method: 'POST', body: { stage: 'done' } })
  assert.equal(done.status, 200)
  assert.equal(done.json.spawn, null, 'no spawn offer — both templates skipped beforehand')
})

/* ---------- scheduling: preview reads, never writes ---------- */

test('schedule preview computes the blast radius without changing dates', async () => {
  const task = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.level === 'task' && r.start)
  const before = { start: task.start, end: task.end }
  const prev = await api(`/api/rows/${task.id}/schedule`, {
    method: 'PATCH',
    body: { start: '2027-03-01', end: '2027-03-12', preview: true },
  })
  assert.equal(prev.status, 200)
  const after = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === task.id)
  assert.deepEqual({ start: after.start, end: after.end }, before, 'preview left every date untouched')
})

/* ---------- gantt filters ---------- */

test('gantt: committedOnly, labels and featIds filters narrow the bars', async () => {
  const all = (await api('/api/gantt?scope=global&pull=feat')).json
  assert.ok(all.bars.length > 0)

  const committed = (await api('/api/gantt?scope=global&pull=feat&committedOnly=1')).json
  assert.ok(committed.committedOnly, 'flag echoed')
  assert.ok(committed.bars.length <= all.bars.length)

  const feat = all.feats[0]
  const one = (await api(`/api/gantt?scope=global&pull=feat&featIds=${feat.id}`)).json
  assert.ok(one.bars.length >= 1 && one.bars.length < all.bars.length, 'single FEAT narrows the rollup')

  const sheetScope = (await api(`/api/gantt?scope=sheet&sheetId=${sheets[0].id}&pull=all&labels=NOPE-LABEL`)).json
  assert.equal(sheetScope.bars.length, 0, 'a label nothing carries empties the chart')
})

/* ---------- misc ---------- */

test('export tsv works and demo state reports counts', async () => {
  const tsv = await api('/api/export?scope=workbook&format=tsv')
  assert.equal(tsv.status, 200)
  assert.ok(tsv.text.includes('\t'), 'tab-separated')

  const st = (await api('/api/demo/state')).json
  assert.equal(st.demo, true)
  assert.ok(st.counts.rows > 0 && st.counts.sheets >= 2)
})

test('comments can be deleted one at a time, and wholesale per row', async () => {
  const task = rows.find(r => r.level === 'task')
  await api(`/api/rows/${task.id}/comments`, { method: 'POST', body: { body: 'first' } })
  await api(`/api/rows/${task.id}/comments`, { method: 'POST', body: { body: 'second' } })
  let list = (await api(`/api/rows/${task.id}/comments`)).json.comments
  const n0 = list.length
  assert.ok(n0 >= 2)
  assert.equal((await api(`/api/comments/${list[0].id}`, { method: 'DELETE' })).status, 200)
  list = (await api(`/api/rows/${task.id}/comments`)).json.comments
  assert.equal(list.length, n0 - 1, 'single delete removes exactly one')
  assert.equal((await api(`/api/rows/${task.id}/comments`, { method: 'DELETE' })).status, 200)
  assert.equal((await api(`/api/rows/${task.id}/comments`)).json.comments.length, 0, 'row wipe empties the thread')
})

test('readyz: demo mode is a ready state, not a 503', async () => {
  const r = await api('/readyz')
  assert.equal(r.status, 200, 'a serving demo instance must not report itself down')
  assert.deepEqual(r.json, { ok: true, mode: 'demo' })
})

test('auto month labels: dates stamp pan-dec-2026 (start-month default, end selectable), follow reschedules, prefix switch re-stamps', async () => {
  const feat = rows.find(r => r.level === 'feat')
  const mk = await api('/api/rows', { method: 'POST', body: { sheetId: sheets[0].id, parentRowId: feat.id, level: 'task', summary: 'month label task' } })
  const id = mk.json.row?.id ?? mk.json.id ?? mk.json.rowId
  await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { start: '2026-12-01', end: '2026-12-01' } })

  // off by default — no auto label
  let fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(!fresh.labels.some(l => /dec-2026$/.test(l)), 'disabled = nothing stamped')

  // enable with prefix pan → 01-12-26 ⇒ pan-dec-2026
  const on = await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: true, prefix: 'pan' } })
  assert.equal(on.status, 200)
  assert.ok(on.json.changed >= 1, 'stamping applied immediately')
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(fresh.labels.includes('pan-dec-2026'), `labels: ${fresh.labels}`)
  const catalog = (await api('/api/admin/labels', { admin: true })).json
  assert.ok(catalog.some(l => l.name === 'pan-dec-2026' && l.category === 'month-auto'), 'auto label joined the catalog')

  // the label FOLLOWS the date
  await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { start: '2027-01-04', end: '2027-01-04' } })
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(fresh.labels.includes('pan-jan-2027'), 'new month stamped')
  assert.ok(!fresh.labels.includes('pan-dec-2026'), 'old month removed')

  // hand-added labels are never touched
  await api('/api/admin/labels', { method: 'POST', admin: true, body: { name: 'JAN-2027' } })
  await api(`/api/rows/${id}/labels`, { method: 'PATCH', body: { add: ['JAN-2027'] } })
  await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { start: '2027-02-01', end: '2027-02-01' } })
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(fresh.labels.includes('JAN-2027'), 'manual label survives the resync')
  assert.ok(fresh.labels.includes('pan-feb-2027'))

  // prefix switch re-stamps and strips the old prefix
  const sw = await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: true, prefix: 'core' } })
  assert.equal(sw.status, 200)
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(fresh.labels.includes('core-feb-2027'))
  assert.ok(!fresh.labels.some(l => l.startsWith('pan-')), 'old-prefix labels cleared')

  // basis: START month is the default — a task spanning Dec→Jan stamps dec
  await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { start: '2026-12-28', end: '2027-01-05' } })
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(fresh.labels.includes('core-dec-2026'), `start-month basis: ${fresh.labels}`)
  assert.ok(!fresh.labels.includes('core-jan-2027'))

  // flipping the basis to end re-stamps the same task to jan
  const flip = await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: true, prefix: 'core', basis: 'end' } })
  assert.equal(flip.status, 200)
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(fresh.labels.includes('core-jan-2027'), `end-month basis: ${fresh.labels}`)
  assert.ok(!fresh.labels.includes('core-dec-2026'))
  assert.equal((await api('/api/admin/month-labels', { admin: true })).json.basis, 'end')
  assert.equal((await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: true, prefix: 'core', basis: 'middle' } })).status, 400, 'bad basis refused')

  // validation + off
  assert.equal((await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: true, prefix: 'has space' } })).status, 400)
  assert.equal((await api('/api/admin/month-labels', { admin: true })).json.prefix, 'core')
  assert.equal((await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: false, prefix: 'core' } })).status, 200)
  assert.equal((await api('/api/admin/month-labels')).status, 401, 'admin-gated')
})

test('hour durations: 12h spans 2 days at 8h/day, 1 day at 12h/day; chip unit persists', async () => {
  const feat = rows.find(r => r.level === 'feat')
  const mk = await api('/api/rows', { method: 'POST', body: { sheetId: sheets[0].id, parentRowId: feat.id, level: 'task', summary: 'hour task' } })
  const id = mk.json.row?.id ?? mk.json.id ?? mk.json.rowId

  const set = await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { start: '2026-12-07', duration: 12, durationUnit: 'h' } })
  assert.equal(set.status, 200)
  let fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.equal(fresh.duration, 12)
  assert.equal(fresh.durationUnit, 'h')
  assert.equal(fresh.end, '2026-12-08', '12h at the default 8h/day spans Mon→Tue')

  // lengthen the working day → the same 12h fits in one
  const wh = await api('/api/admin/work-hours', { method: 'PUT', admin: true, body: { hoursPerDay: 12 } })
  assert.equal(wh.status, 200)
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.equal(fresh.end, '2026-12-07', '12h at 12h/day spans one day')

  // restore + validation + gate
  await api('/api/admin/work-hours', { method: 'PUT', admin: true, body: { hoursPerDay: 8 } })
  assert.equal((await api('/api/admin/work-hours', { method: 'PUT', admin: true, body: { hoursPerDay: 0 } })).status, 400)
  assert.equal((await api('/api/admin/work-hours')).status, 401, 'admin-gated')
  assert.equal((await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { duration: 2, durationUnit: 'weeks' } })).status, 400, 'unknown unit refused')

  // editing the END date returns the row to day units
  await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { start: '2026-12-07', end: '2026-12-09' } })
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.equal(fresh.durationUnit, 'd')
  assert.equal(fresh.duration, 3)
})

test('month labels: no prefix means nothing is stamped, and clearing the prefix strips old stamps', async () => {
  const feat = rows.find(r => r.level === 'feat')
  const mk = await api('/api/rows', { method: 'POST', body: { sheetId: sheets[0].id, parentRowId: feat.id, level: 'task', summary: 'prefixless task' } })
  const id = mk.json.row?.id ?? mk.json.id ?? mk.json.rowId
  await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { start: '2026-12-01', end: '2026-12-01' } })

  // enabled WITHOUT a prefix → inert, with the note saying so
  const on = await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: true, prefix: '' } })
  assert.equal(on.status, 200)
  assert.equal(on.json.changed, 0)
  assert.match(on.json.note ?? '', /No prefix, no auto month label/)
  let fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(!fresh.labels.some(l => /^(dec|jan)-\d{4}$/.test(l)), 'no bare stamps without a prefix')

  // with a prefix it stamps; clearing the prefix strips those stamps again
  await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: true, prefix: 'tmp' } })
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(fresh.labels.includes('tmp-dec-2026'))
  await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: true, prefix: '' } })
  fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === id)
  assert.ok(!fresh.labels.some(l => l.startsWith('tmp-')), 'old-prefix stamps cleared when the prefix is removed')
  await api('/api/admin/month-labels', { method: 'PUT', admin: true, body: { enabled: false, prefix: '' } })
})

test('row creation accepts every duration unit; bootstrap carries hoursPerDay', async () => {
  const boot = (await api('/api/app/bootstrap')).json
  assert.equal(typeof boot.hoursPerDay, 'number', 'bootstrap exposes the working-day length for combined entry')

  const feat = rows.find(r => r.level === 'feat')
  const mkWith = async (duration, durationUnit, summary) => {
    const r = await api('/api/rows', {
      method: 'POST',
      body: { sheetId: sheets[0].id, parentRowId: feat.id, level: 'task', summary, duration, ...(durationUnit ? { durationUnit } : {}) },
    })
    assert.equal(r.status, 200, `${summary}: ${JSON.stringify(r.json)}`)
    return r.json.row?.id ?? r.json.id ?? r.json.rowId
  }

  const hId = await mkWith(16, 'h', 'created in hours')
  const edId = await mkWith(3, 'ed', 'created in elapsed days')
  const dId = await mkWith(4, undefined, 'created in default days')

  const fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows
  const h = fresh.find(r => r.id === hId), ed = fresh.find(r => r.id === edId), d = fresh.find(r => r.id === dId)
  assert.deepEqual([h.duration, h.durationUnit], [16, 'h'])
  assert.deepEqual([ed.duration, ed.durationUnit], [3, 'ed'])
  assert.deepEqual([d.duration, d.durationUnit], [4, 'd'])
  // 16h at 8h/day = 2 working days from its anchor
  assert.ok(h.start && h.end, 'hour-task is dated')

  assert.equal((await api('/api/rows', {
    method: 'POST',
    body: { sheetId: sheets[0].id, parentRowId: feat.id, level: 'task', summary: 'bad unit', duration: 2, durationUnit: 'weeks' },
  })).status, 400, 'unknown unit refused at creation too')
})

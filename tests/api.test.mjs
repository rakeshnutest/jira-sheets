/**
 * API integration suite. Boots a real server on a throwaway port with a
 * temp data dir (fresh DB + KEK), seeds the demo workbook, then exercises
 * every behavioral contract the UI depends on. No network beyond localhost;
 * Jira/GitHub verification endpoints are only tested for their offline
 * validation paths.
 *
 * Run: npm test
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 9321 + (process.pid % 200) // avoid the launchd app (9100) and parallel runs
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'chia-test-'))
let server
let adminCookie = ''

async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: {
      // Fastify 400s an empty body when content-type says JSON, so only
      // declare JSON when we actually send one.
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.admin ? { cookie: adminCookie } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON (export formats) */ }
  return { status: res.status, json, text, headers: res.headers }
}

before(async () => {
  server = spawn(process.execPath,
    ['--no-warnings=ExperimentalWarning', '--experimental-strip-types', 'src/server/index.ts'],
    {
      env: {
        ...process.env,
        PORT: String(PORT),
        JIRASHEETS_DATA_DIR: dataDir,
        JIRASHEETS_ADMIN_PASSWORD: '', // use the seeded panacea/panacea default
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  let bootLog = ''
  server.stdout.on('data', d => { bootLog += d })
  server.stderr.on('data', d => { bootLog += d })
  const deadline = Date.now() + 30_000
  for (;;) {
    try {
      const r = await fetch(BASE + '/healthz')
      if (r.ok) break
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('server did not boot:\n' + bootLog)
    if (server.exitCode !== null) throw new Error('server exited during boot:\n' + bootLog)
    await new Promise(r => setTimeout(r, 200))
  }
  // Seed the demo workbook exactly like a fresh install demo.
  assert.equal((await api('/api/demo/reset', { method: 'POST' })).status, 200)
  assert.equal((await api('/api/setup/skip', { method: 'POST' })).status, 200)
  // Admin session for the admin-gated assertions.
  const login = await api('/api/admin/login', { method: 'POST', body: { username: 'panacea', password: 'panacea' } })
  assert.equal(login.status, 200)
  adminCookie = (login.headers.get('set-cookie') || '').split(';')[0]
  assert.ok(adminCookie, 'admin login must set a session cookie')
})

after(() => {
  server?.kill('SIGTERM')
  rmSync(dataDir, { recursive: true, force: true })
})

// ---------- helpers over the seeded demo ----------
let boot, sheets, rowsBySheet = {}

async function loadWorld() {
  boot = (await api('/api/app/bootstrap')).json
  sheets = boot.sheets
  for (const s of sheets) rowsBySheet[s.id] = (await api(`/api/sheets/${s.id}/rows`)).json.rows
}
const firstRow = (level, sheetIdx = 0) => rowsBySheet[sheets[sheetIdx].id].find(r => r.level === level)
const boardIds = board => board.columns.flatMap(c => c.rows.map(k => k.id))

// ---------- meta ----------
test('GET /api self-describes every endpoint group', async () => {
  const r = await api('/api')
  assert.equal(r.status, 200)
  assert.equal(r.json.name, 'Chia')
  for (const g of ['meta', 'setup', 'sheets', 'rows', 'scheduling', 'boards', 'io', 'git', 'admin'])
    assert.ok(Array.isArray(r.json.endpoints[g]) && r.json.endpoints[g].length, `group ${g}`)
})

test('bootstrap exposes sheets, stages, nesting rules — and no secrets', async () => {
  await loadWorld()
  assert.ok(sheets.length >= 2, 'demo seeds multiple epics')
  assert.deepEqual(boot.allowedChildren.epic, ['feat'])
  assert.deepEqual(boot.allowedChildren.feat, ['task', 'subtask'])
  assert.deepEqual(boot.allowedChildren.subtask, [])
  assert.equal(boot.stages.length, 6, 'six pipeline stages')
  assert.ok(!/ghp_|github_pat_|Bearer /.test(JSON.stringify(boot)), 'no credential material')
})

// ---------- nesting rules ----------
test('row nesting: EPIC→FEAT only; FEAT→TASK/SUBTASK; no FEAT under FEAT', async () => {
  const sheet = sheets[0]
  const epicRow = firstRow('epic')
  const feat = firstRow('feat')

  const badFeat = await api('/api/rows', { method: 'POST', body: { sheetId: sheet.id, parentRowId: feat.id, level: 'feat', summary: 'nested feat' } })
  assert.equal(badFeat.status, 409, 'FEAT under FEAT refused')

  const badTask = await api('/api/rows', { method: 'POST', body: { sheetId: sheet.id, parentRowId: epicRow.id, level: 'task', summary: 'task under epic' } })
  assert.equal(badTask.status, 409, 'TASK directly under EPIC refused')

  const okTask = await api('/api/rows', { method: 'POST', body: { sheetId: sheet.id, parentRowId: feat.id, level: 'task', summary: 'test task A' } })
  assert.equal(okTask.status, 200)
  const taskId = okTask.json.row?.id ?? okTask.json.id ?? okTask.json.rowId
  assert.ok(taskId, 'create returns the new row id')

  const okSub = await api('/api/rows', { method: 'POST', body: { sheetId: sheet.id, parentRowId: taskId, level: 'subtask', summary: 'test sub A' } })
  assert.equal(okSub.status, 200, 'SUBTASK under TASK allowed')
  const subId = okSub.json.row?.id ?? okSub.json.id ?? okSub.json.rowId

  const badUnderSub = await api('/api/rows', { method: 'POST', body: { sheetId: sheet.id, parentRowId: subId, level: 'task', summary: 'x' } })
  assert.equal(badUnderSub.status, 409, 'nothing nests under SUBTASK')

  const orphan = await api('/api/rows', { method: 'POST', body: { sheetId: sheet.id, level: 'task', summary: 'no parent' } })
  assert.equal(orphan.status, 400, 'non-epic without parent refused')
  await loadWorld()
})

// ---------- tri-state commit + boards ----------
test('commit is tri-state and only committed rows reach the kanban board', async () => {
  const task = firstRow('task')
  for (const [sent, stored] of [[true, 1], [false, 0], [null, null]]) {
    const r = await api(`/api/rows/${task.id}/commit`, { method: 'POST', body: { committed: sent } })
    assert.equal(r.status, 200)
    assert.equal(r.json.committed, stored, `tri-state ${sent} → ${stored}`)
  }
  await api(`/api/rows/${task.id}/commit`, { method: 'POST', body: { committed: true } })
  assert.ok(boardIds((await api('/api/board')).json).includes(task.id), 'committed task on board')

  await api(`/api/rows/${task.id}/commit`, { method: 'POST', body: { committed: false } })
  assert.ok(!boardIds((await api('/api/board')).json).includes(task.id), 'deferred task off board')
  await api(`/api/rows/${task.id}/commit`, { method: 'POST', body: { committed: true } })
})

test('commit board returns the three tri-state lanes', async () => {
  const cb = (await api('/api/commit-board')).json
  assert.deepEqual(cb.columns.map(c => c.id).sort(), ['committed', 'deferred', 'undecided'])
})

test('sheetIds=-1 sentinel means “explicitly none” on board, commit board and gantt', async () => {
  const board = (await api('/api/board?sheetIds=-1')).json
  assert.equal(boardIds(board).length, 0, 'kanban board empty')
  const cb = (await api('/api/commit-board?sheetIds=-1')).json
  assert.equal(cb.columns.reduce((n, c) => n + c.count, 0), 0, 'commit board empty')
  const g = (await api('/api/gantt?scope=global&pull=feat&sheetIds=-1')).json
  assert.equal(g.bars.length, 0, 'gantt sentinel empty')
})

test('gantt global pull=feat returns feat rollup bars with deps and feats list', async () => {
  const g = (await api('/api/gantt?scope=global&pull=feat')).json
  assert.ok(g.bars.length > 0, 'bars present')
  assert.ok(Array.isArray(g.feats) && g.feats.length > 0, 'feat list for the FEAT filter')
  assert.ok(Array.isArray(g.deps), 'deps present')
  const sheetScoped = (await api(`/api/gantt?scope=sheet&sheetId=${sheets[0].id}&pull=all`)).json
  assert.ok(sheetScoped.bars.length >= g.bars.filter(b => b.sheetId === sheets[0].id).length, 'sheet scope shows full tree')
})

// ---------- close gate + spawn ----------
test('Done is gated on a code/design link; spawning is ledger-guarded', async () => {
  const sheet = sheets[0]
  const feat = firstRow('feat')
  const mk = await api('/api/rows', { method: 'POST', body: { sheetId: sheet.id, parentRowId: feat.id, level: 'task', summary: 'gate test task' } })
  const id = mk.json.row?.id ?? mk.json.id ?? mk.json.rowId

  const gate = (await api(`/api/rows/${id}/close-gate`)).json
  assert.equal(gate.pass, false, 'gate closed without links')

  const toDone = await api(`/api/rows/${id}/stage`, { method: 'POST', body: { stage: 'done' } })
  assert.equal(toDone.status, 409, 'done refused without link')
  assert.equal(toDone.json.error.code, 'close_gate')

  await api(`/api/rows/${id}/links`, { method: 'POST', body: { type: 'pr', url: 'https://github.com/acme/repo/pull/42' } })
  assert.equal((await api(`/api/rows/${id}/close-gate`)).json.pass, true, 'PR link satisfies the gate')

  const done = await api(`/api/rows/${id}/stage`, { method: 'POST', body: { stage: 'done' } })
  assert.equal(done.status, 200)
  assert.ok(done.json.spawn?.templates?.length === 2, 'done offers testing + automation templates')

  const spawn1 = await api(`/api/rows/${id}/spawn`, {
    method: 'POST',
    body: { templates: [
      { id: 'testing', summary: '[Testing] gate test task' },
      { id: 'automation', summary: '[Automation] gate test task' },
    ] },
  })
  assert.equal(spawn1.status, 200)
  assert.equal(spawn1.json.created.length, 2, 'testing + automation created')

  const spawn2 = await api(`/api/rows/${id}/spawn`, {
    method: 'POST',
    body: { templates: [{ id: 'testing', summary: 'dup' }, { id: 'automation', summary: 'dup' }] },
  })
  assert.equal(spawn2.json.created.length, 0, 'spawn ledger blocks duplicates')
  assert.equal(spawn2.json.skipped.length, 2, 'both reported as already created')
  await loadWorld()
})

// ---------- scheduling ----------
test('PATCH schedule: editing end derives duration over working days', async () => {
  const task = rowsBySheet[sheets[0].id].find(r => r.level === 'task' && r.start)
  assert.ok(task, 'demo has a dated task')
  const r = await api(`/api/rows/${task.id}/schedule`, {
    method: 'PATCH', body: { start: '2026-12-07', end: '2026-12-11' }, // Mon..Fri
  })
  assert.equal(r.status, 200)
  const fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(x => x.id === task.id)
  assert.equal(fresh.duration, 5, 'Mon–Fri inclusive = 5 working days')
})

test('end before start is refused', async () => {
  const task = firstRow('task')
  const r = await api(`/api/rows/${task.id}/schedule`, { method: 'PATCH', body: { start: '2026-12-11', end: '2026-12-07' } })
  assert.equal(r.status, 400)
})

test('dependencies: ancestors excluded from candidates, cycles refused with the loop named', async () => {
  await loadWorld()
  const rows = rowsBySheet[sheets[0].id]
  const feat = rows.find(r => r.level === 'feat')
  const child = rows.find(r => r.level === 'task' && r.parentId === feat.id)
  assert.ok(child, 'feat has a task child')

  const cands = (await api(`/api/rows/${child.id}/predecessor-candidates`)).json
  const candIds = cands.groups.flatMap(g => g.candidates.map(r => r.id))
  assert.ok(!candIds.includes(feat.id), 'own parent FEAT not offered')
  assert.ok(!candIds.includes(child.id), 'self not offered')

  const scoped = await api('/api/dependencies', { method: 'POST', body: { succRowId: child.id, predRowId: feat.id } })
  assert.equal(scoped.status, 409, 'depending on an ancestor refused server-side too')

  const tasks = rows.filter(r => r.level === 'task' && r.parentId === feat.id && !r.predecessors.length)
  if (tasks.length >= 2) {
    const [a, b] = tasks
    const d1 = await api('/api/dependencies', { method: 'POST', body: { succRowId: b.id, predRowId: a.id, type: 'FS', lag: 0 } })
    assert.equal(d1.status, 200)
    const d2 = await api('/api/dependencies', { method: 'POST', body: { succRowId: a.id, predRowId: b.id, type: 'FS', lag: 0 } })
    assert.equal(d2.status, 409, 'cycle refused')
    assert.match(d2.json.error.message, /cycle/i)
    // clean up via the dependency id the row now carries
    const fresh = (await api(`/api/sheets/${sheets[0].id}/rows`)).json.rows.find(r => r.id === b.id)
    const dep = fresh.predecessors.find(p => p.rowId === b.id)
    if (dep) assert.equal((await api(`/api/dependencies/${dep.id}`, { method: 'DELETE' })).status, 200)
  }
})

test('latest of multiple predecessors drives the successor start', async () => {
  await loadWorld()
  const sheet = sheets[0]
  const feat = rowsBySheet[sheet.id].find(r => r.level === 'feat')
  const mkRow = async (summary, start, duration) => {
    const r = await api('/api/rows', { method: 'POST', body: { sheetId: sheet.id, parentRowId: feat.id, level: 'task', summary } })
    const id = r.json.row?.id ?? r.json.id ?? r.json.rowId
    const s = await api(`/api/rows/${id}/schedule`, { method: 'PATCH', body: { start, duration } })
    assert.equal(s.status, 200, `schedule ${summary}`)
    return id
  }
  const early = await mkRow('pred early', '2026-12-07', 2)  // ends Tue 12-08
  const late = await mkRow('pred late', '2026-12-07', 5)    // ends Fri 12-11
  const succ = await mkRow('successor', '2026-12-07', 1)
  assert.equal((await api('/api/dependencies', { method: 'POST', body: { succRowId: succ, predRowId: early } })).status, 200)
  assert.equal((await api('/api/dependencies', { method: 'POST', body: { succRowId: succ, predRowId: late } })).status, 200)
  const fresh = (await api(`/api/sheets/${sheet.id}/rows`)).json.rows.find(r => r.id === succ)
  assert.equal(fresh.start, '2026-12-14', 'starts after the LATER predecessor (Fri 12-11 → next Mon)')
  const driving = fresh.predecessors.find(p => p.driving)
  assert.ok(driving, 'one predecessor is marked as driving')
  assert.equal(driving.predEnd, '2026-12-11', 'the later predecessor drives')
})

// ---------- pin / story ----------
test('pin floats the card onto the Pinned board regardless of commit', async () => {
  await loadWorld()
  const task = firstRow('task')
  await api(`/api/rows/${task.id}/commit`, { method: 'POST', body: { committed: null } })
  assert.equal((await api(`/api/rows/${task.id}/pin`, { method: 'POST', body: { pinned: true } })).status, 200)
  const pinned = (await api('/api/board?pinned=1')).json
  assert.ok(boardIds(pinned).includes(task.id), 'uncommitted but pinned card shows on the pinned board')
  await api(`/api/rows/${task.id}/pin`, { method: 'POST', body: { pinned: false } })
  await api(`/api/rows/${task.id}/commit`, { method: 'POST', body: { committed: true } })
})

test('executive story caps at 4 hand-written lines; emptied line is removed', async () => {
  for (let i = 0; i < 4; i++) {
    const r = await api('/api/story', { method: 'POST', body: { text: `story line ${i + 1}` } })
    assert.equal(r.status, 200)
  }
  const fifth = await api('/api/story', { method: 'POST', body: { text: 'one too many' } })
  assert.equal(fifth.status, 409, 'fifth line refused')

  const items = (await api('/api/story')).json.items
  assert.equal(items.length, 4)
  const patch = await api(`/api/story/${items[0].id}`, { method: 'PATCH', body: { text: '' } })
  assert.equal(patch.json.removed, true, 'blanking a line removes it')
  for (const it of (await api('/api/story')).json.items)
    await api(`/api/story/${it.id}`, { method: 'DELETE' })
  assert.equal((await api('/api/story')).json.items.length, 0)
})

// ---------- comments + standup ----------
test('comments author as the token user; standup tick is clear/re-flag, never delete', async () => {
  await loadWorld()
  const task = firstRow('task')
  const c = await api(`/api/rows/${task.id}/comments`, { method: 'POST', body: { body: 'standup: on track' } })
  assert.equal(c.status, 200)
  const list = (await api(`/api/rows/${task.id}/comments`)).json.comments
  assert.ok(list.length >= 1)
  assert.ok(list[0].author_display, 'comment attributed to the service account, not a chosen name')

  let fresh = (await api(`/api/sheets/${task.sheetId}/rows`)).json.rows.find(r => r.id === task.id)
  assert.equal(fresh.commentedSinceClear, true, 'new comment flags the row for standup')

  assert.equal((await api(`/api/sheets/${task.sheetId}/comments/clear-status`, { method: 'POST' })).status, 200)
  fresh = (await api(`/api/sheets/${task.sheetId}/rows`)).json.rows.find(r => r.id === task.id)
  assert.equal(fresh.commentedSinceClear, false, 'tick cleared')
  const still = (await api(`/api/rows/${task.id}/comments`)).json.comments
  assert.ok(still.length >= 1, 'clearing status never deletes comments')
})

// ---------- export ----------
test('export JSON loses nothing: comments, labels, dates, tri-state commit', async () => {
  const r = await api('/api/export?scope=workbook&format=json')
  assert.equal(r.status, 200)
  const rows = r.json.rows
  assert.ok(rows.length > 10)
  const cols = Object.keys(rows[0])
  for (const want of ['Summary', 'Description', 'Start', 'End', 'Commit', 'Labels', 'Comments', 'Stage', 'Date missed', 'Tested'])
    assert.ok(cols.includes(want), `column "${want}"`)
  assert.ok(rows.some(x => String(x.Comments || '').includes('standup: on track')), 'posted comment present in export')
  assert.ok(rows.some(x => x.Commit === 'committed'), 'tri-state commit survives as words')
})

test('per-tab export: view=board matches the board, with a Board column', async () => {
  const board = (await api('/api/board')).json
  const boardCount = board.columns.flatMap(c => c.rows).length
  const exp = await api('/api/export?format=json&view=board')
  assert.equal(exp.status, 200)
  assert.equal(exp.json.rows.length, boardCount, 'board export matches board contents')
  assert.ok(Object.keys(exp.json.rows[0]).includes('Board column'))
})

test('export serves csv, md and html too', async () => {
  for (const f of ['csv', 'md', 'html']) {
    const r = await api(`/api/export?scope=workbook&format=${f}`)
    assert.equal(r.status, 200, `format=${f}`)
    assert.ok(r.text.length > 500, `format=${f} has substance`)
  }
})

// ---------- push payloads ----------
test('push payloads are Jira DC REST v2 JSON with TODO placeholders', async () => {
  const r = await api('/api/push/payloads')
  assert.equal(r.status, 200)
  const ops = r.json.operations ?? r.json.ops ?? []
  assert.ok(ops.length > 0, 'pending operations exist in the demo')
  for (const op of ops) {
    assert.ok(op.method && op.path, 'HTTP method and path present')
    assert.match(op.path, /\/rest\/api\/2\//, 'Jira DC REST v2 path')
  }
  assert.match(JSON.stringify(r.json), /__TODO_/, 'unresolved instance config surfaces as placeholders')
})

// ---------- admin gate + label hygiene ----------
test('admin routes 401 without a session and work with one', async () => {
  assert.equal((await api('/api/admin/kpis')).status, 401)
  assert.equal((await api('/api/admin/kpis', { admin: true })).status, 200)
})

test('labels: whitespace refused with a hyphen suggestion; bulk month add skips dups', async () => {
  const bad = await api('/api/admin/labels', { method: 'POST', admin: true, body: { name: 'has space' } })
  assert.equal(bad.status, 400)

  const ok = await api('/api/admin/labels', { method: 'POST', admin: true, body: { name: 'TEST-LBL' } })
  assert.equal(ok.status, 200)

  const bulk = await api('/api/admin/labels/bulk', {
    method: 'POST', admin: true, body: { names: ['JAN-2027', 'FEB-2027', 'MAR-2027', 'TEST-LBL'] },
  })
  assert.equal(bulk.status, 200)
  assert.ok(bulk.json.skipped.length >= 1, 'existing label skipped, not duplicated')
  const names = (await api('/api/admin/labels', { admin: true })).json.map(l => l.name)
  for (const m of ['JAN-2027', 'FEB-2027', 'MAR-2027']) assert.ok(names.includes(m), m)
})

test('row labels must come from the catalog; rejects are reported, not applied', async () => {
  const task = firstRow('task')
  const r = await api(`/api/rows/${task.id}/labels`, { method: 'PATCH', body: { add: ['NOT-IN-CATALOG-XYZ'] } })
  assert.equal(r.status, 200)
  assert.ok(r.json.rejected.includes('NOT-IN-CATALOG-XYZ'), 'unknown label rejected')
  assert.ok(!r.json.labels.includes('NOT-IN-CATALOG-XYZ'))
  const ok = await api(`/api/rows/${task.id}/labels`, { method: 'PATCH', body: { add: ['JAN-2027'] } })
  assert.ok(ok.json.labels.includes('JAN-2027'), 'catalog label applied')
  await api(`/api/rows/${task.id}/labels`, { method: 'PATCH', body: { remove: ['JAN-2027'] } })
})

// ---------- holidays reshape the schedule ----------
test('calendar holidays round-trip and recompute succeeds', async () => {
  const cals = (await api('/api/admin/calendars', { admin: true })).json
  assert.ok(cals.length >= 1)
  const cal = cals[0]
  const add = await api(`/api/admin/calendars/${cal.id}/holidays`, {
    method: 'POST', admin: true, body: { date: '2026-12-09', label: 'Test holiday' },
  })
  assert.equal(add.status, 200)
  const rec = await api('/api/schedule/recompute', { method: 'POST', body: {} })
  assert.equal(rec.status, 200)
  assert.equal((await api(`/api/admin/calendars/${cal.id}/holidays/2026-12-09`, { method: 'DELETE', admin: true })).status, 200)
  await api('/api/schedule/recompute', { method: 'POST', body: {} })
})

// ---------- secrets never leak ----------
test('no route returns token material; git rotation is admin-only', async () => {
  const git = (await api('/api/git/status')).json
  assert.ok(!JSON.stringify(git).match(/ghp_|github_pat_/), 'git status shows fingerprint only')
  const setup = await api('/api/setup/git-token', { method: 'POST', body: { token: '' } })
  assert.equal(setup.status, 400, 'empty token rejected offline')
  const put = await api('/api/git/token', { method: 'PUT', body: { token: 'x' } })
  assert.equal(put.status, 401, 'rotation is admin-only')
})

// ---------- sheets CRUD ----------
test('sheet create/rename/delete round-trip; new epic sheet gets its epic row', async () => {
  const mk = await api('/api/sheets', { method: 'POST', body: { name: 'Throwaway Epic' } })
  assert.equal(mk.status, 200)
  const id = mk.json.sheetId
  const rows = (await api(`/api/sheets/${id}/rows`)).json.rows
  assert.equal(rows[0].level, 'epic', 'sheet is born with its EPIC row')
  assert.equal((await api(`/api/sheets/${id}`, { method: 'PATCH', body: { name: 'Renamed Epic' } })).status, 200)
  assert.equal((await api(`/api/sheets/${id}`, { method: 'DELETE' })).status, 200)
  const names = (await api('/api/app/bootstrap')).json.sheets.map(s => s.name)
  assert.ok(!names.includes('Renamed Epic'))
})

test('boards filter by FEAT: featIds narrows kanban, pinned and commit board; -1 = none', async () => {
  await loadWorld()
  const board = (await api('/api/board')).json
  assert.ok(Array.isArray(board.feats) && board.feats.length > 0, 'board response lists feats for the dropdown')
  const feat = board.feats[0]

  const narrowed = (await api(`/api/board?featIds=${feat.id}`)).json
  const cards = narrowed.columns.flatMap(c => c.rows)
  assert.ok(cards.length > 0, 'the demo feat has committed cards')
  assert.ok(cards.every(c => c.feat && c.feat.id === feat.id), 'every card belongs to the selected FEAT')

  assert.equal(boardIds((await api('/api/board?featIds=-1')).json).length, 0, 'feat sentinel empties the kanban')

  const cb = (await api(`/api/commit-board?featIds=${feat.id}`)).json
  const cbRows = cb.columns.flatMap(c => c.groups.flatMap(g => g.rows))
  assert.ok(cbRows.every(r => r.feat && r.feat.id === feat.id), 'commit board honors the FEAT filter')
  assert.ok(Array.isArray(cb.feats), 'commit board lists feats too')
  assert.equal((await api('/api/commit-board?featIds=-1')).json.columns.reduce((n, c) => n + c.count, 0), 0)

  const exp = await api(`/api/export?format=json&view=board&featIds=${feat.id}`)
  assert.equal(exp.json.rows.length, cards.length, 'per-tab export reproduces the FEAT-filtered board')
})

test('commit filter on all boards: explicit states override defaults and are honored by exports', async () => {
  await loadWorld()
  // ensure at least one row in each bucket
  const rows = rowsBySheet[sheets[0].id].filter(r => r.level === 'task')
  assert.ok(rows.length >= 3)
  await api(`/api/rows/${rows[0].id}/commit`, { method: 'POST', body: { committed: true } })
  await api(`/api/rows/${rows[1].id}/commit`, { method: 'POST', body: { committed: false } })
  await api(`/api/rows/${rows[2].id}/commit`, { method: 'POST', body: { committed: null } })

  // kanban default: committed only
  const def = (await api('/api/board')).json
  assert.equal(def.committedOnly, true)
  assert.ok(!boardIds(def).includes(rows[1].id) && !boardIds(def).includes(rows[2].id))

  // commit=blank overrides the committed-only rule: undecided cards appear
  const blank = (await api('/api/board?commit=blank')).json
  assert.equal(blank.committedOnly, false)
  assert.ok(boardIds(blank).includes(rows[2].id), 'blank row now visible on the kanban')
  assert.ok(!boardIds(blank).includes(rows[0].id), 'committed row excluded by the explicit filter')

  // multiple states
  const two = (await api('/api/board?commit=deferred,blank')).json
  assert.ok(boardIds(two).includes(rows[1].id) && boardIds(two).includes(rows[2].id))
  assert.ok(!boardIds(two).includes(rows[0].id))

  // pinned board: commit filter applies on top of pinned
  await api(`/api/rows/${rows[1].id}/pin`, { method: 'POST', body: { pinned: true } })
  const pinnedAll = (await api('/api/board?pinned=1')).json
  assert.ok(boardIds(pinnedAll).includes(rows[1].id), 'pinned shows regardless of commit by default')
  const pinnedCommitted = (await api('/api/board?pinned=1&commit=committed')).json
  assert.ok(!boardIds(pinnedCommitted).includes(rows[1].id), 'deferred pin filtered out by commit=committed')
  await api(`/api/rows/${rows[1].id}/pin`, { method: 'POST', body: { pinned: false } })

  // commit board lanes narrow
  const cb = (await api('/api/commit-board?commit=deferred')).json
  const cbCounts = Object.fromEntries(cb.columns.map(c => [c.id, c.count]))
  assert.equal(cbCounts.committed, 0)
  assert.equal(cbCounts.undecided, 0)
  assert.ok(cbCounts.deferred >= 1)

  // per-tab export fidelity
  const exp = (await api('/api/export?format=json&view=board&commit=deferred,blank')).json
  assert.equal(exp.rows.length, boardIds(two).length, 'export matches the filtered board')
  assert.ok(exp.rows.every(x => x.Commit !== 'committed'))

  // junk values are ignored, not an error
  assert.equal((await api('/api/board?commit=bogus')).json.committedOnly, true)
})

test('board summary powers the kanban dashboard and matches the columns exactly', async () => {
  const d = (await api('/api/board')).json
  assert.ok(d.summary, 'summary present')
  const colCounts = Object.fromEntries(d.columns.map(c => [c.id, c.rows.length]))
  assert.deepEqual(d.summary.byStage, colCounts, 'per-stage counts equal the column contents')
  assert.equal(d.summary.total, d.columns.reduce((n, c) => n + c.rows.length, 0))
  const all = d.columns.flatMap(c => c.rows)
  assert.equal(d.summary.blocked, all.filter(r => r.blocked).length)
  assert.equal(d.summary.overdue, all.filter(r => r.overdue).length)
  const doneLike = all.filter(r => ['done', 'testing_done', 'automation_done'].includes(r.stage)).length
  assert.equal(d.summary.donePct, all.length ? Math.round(doneLike / all.length * 100) : 0)

  // the summary follows the filters — commit override changes the base set
  const blank = (await api('/api/board?commit=blank')).json
  assert.equal(blank.summary.total, blank.columns.reduce((n, c) => n + c.rows.length, 0), 'summary recomputed under filters')
})

test('a sheet is a Jira component; epics created under it carry that component', async () => {
  const listed = await api('/api/jira/components')
  assert.equal(listed.status, 503, 'no Jira connection in the test server')
  const mk = await api('/api/sheets', { method: 'POST', body: { component: { id: 'c-99', name: 'Networking' } } })
  assert.equal(mk.status, 200)
  assert.equal(mk.json.component, true)
  const again = await api('/api/sheets', { method: 'POST', body: { component: { id: 'c-99', name: 'Networking' } } })
  assert.equal(again.json.sheetId, mk.json.sheetId, 'accepting the same component reuses the sheet')
  assert.equal(again.json.existing, true)
  const epic = await api('/api/rows', { method: 'POST', body: { sheetId: mk.json.sheetId, level: 'epic', summary: 'Overlay fabric', issueKey: 'ENG-1' } })
  assert.equal(epic.status, 200)
  const rows = (await api(`/api/sheets/${mk.json.sheetId}/rows`)).json.rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].level, 'epic')
  assert.equal(rows[0].issueKey, 'ENG-1')
  assert.equal(rows[0].values?.component?.value, 'Networking', 'epic belongs to the component')
  const boot = (await api('/api/app/bootstrap')).json
  const sheet = boot.sheets.find(s => s.id === mk.json.sheetId)
  assert.equal(sheet.component_id, 'c-99')
  assert.equal(sheet.component_name, 'Networking')
  assert.equal((await api(`/api/sheets/${mk.json.sheetId}`, { method: 'DELETE' })).status, 200)
})

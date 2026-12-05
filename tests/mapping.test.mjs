/**
 * Jira mapping layer tests.
 *
 * Part 1 — pure unit tests of the push compiler (src/server/jira/compile.ts):
 * one Chia row in, an ordered group of Jira calls out, driven by the mapping.
 *
 * Part 2 — API tests against a throwaway server: required-field enforcement
 * at creation (company-specific via the admin override), the mapping
 * endpoint, and grouped multi-call payloads.
 *
 * Run: npm test
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileRow, requiredFieldsFor } from '../src/server/jira/compile.ts'
import { MAPPING } from '../config/jira.mapping.ts'

/* ================= Part 1: the compiler, pure ================= */

const baseRow = {
  id: 7, level: 'task', issueKey: null, summary: 'Build the thing',
  description: 'details', stage: 'to_start', start: '2026-12-07', end: '2026-12-11',
  labels: ['committed'], dirty: 0, dirtyFields: [], values: {}, predecessors: [],
}
const baseInput = {
  projectKey: 'PROJ', epicKey: 'PROJ-450', pendingComments: [], mapping: MAPPING,
  issueTypeIds: { epic: '__TODO_ISSUETYPE_EPIC__', feat: '__TODO_ISSUETYPE_FEAT__', task: '__TODO_ISSUETYPE_TASK__', subtask: '__TODO_ISSUETYPE_SUBTASK__' },
  epicNameField: '__TODO_CF_EPIC_NAME__', epicLinkField: '__TODO_CF_EPIC_LINK__',
}

test('compiler: a new task carrying a link becomes TWO calls in one ordered group', () => {
  const { ops } = compileRow({
    ...baseInput,
    row: { ...baseRow, values: { links: [{ type: 'pr', url: 'https://github.com/x/pull/1', title: 'the PR' }] } },
  })
  const create = ops.find(o => o.op === 'create')
  const comment = ops.find(o => o.op === 'comment')
  assert.ok(create && comment, 'create + comment both emitted')
  assert.equal(create.group, comment.group, 'same group')
  assert.ok(create.seq < comment.seq, 'create replays first')
  assert.equal(create.path, '/rest/api/2/issue')
  assert.equal(comment.path, '/rest/api/2/issue/{createdKey}/comment', 'comment waits for the created key')
  assert.match(comment.body.body, /pr: https:\/\/github.com\/x\/pull\/1 — the PR/, 'link lands as a templated comment')
  assert.match(comment.note, /createdKey/, 'replay instruction attached')
})

test('compiler: an EPIC design doc maps to a PRD comment on the epic', () => {
  const { ops } = compileRow({
    ...baseInput,
    row: {
      ...baseRow, level: 'epic', issueKey: 'PROJ-450',
      dirty: 1, dirtyFields: ['links'],
      values: { links: [{ type: 'design', url: 'https://docs.example.com/prd' }] },
    },
  })
  const comment = ops.find(o => o.op === 'comment')
  assert.ok(comment, 'design doc becomes a comment call')
  assert.equal(comment.body.body, 'Design doc / PRD: https://docs.example.com/prd')
  assert.equal(comment.path, '/rest/api/2/issue/PROJ-450/comment')
})

test('compiler: field targets fold into ONE create body (assignee, priority, duedate, components, sub-label)', () => {
  const { ops } = compileRow({
    ...baseInput,
    row: {
      ...baseRow,
      values: {
        priority: { id: 'High', value: 'High' },
        owner: { name: 'asharma', displayName: 'A. Sharma' },
        component: { id: 'auth', value: 'Auth' },
        subcomponent: { id: 'oidc', value: 'OIDC' },
      },
    },
  })
  const create = ops.find(o => o.op === 'create')
  const f = create.body.fields
  assert.deepEqual(f.priority, { name: 'High' })
  assert.deepEqual(f.assignee, { name: 'asharma' }, 'DC name, not accountId')
  assert.equal(f.duedate, '2026-12-11', 'end → duedate')
  assert.deepEqual(f.components, [{ name: 'Auth' }])
  assert.ok(f.labels.includes('sub-OIDC'), 'sub-component folded as a prefixed label')
  assert.equal(f['__TODO_CF_START_DATE__'], '2026-12-07', 'start → TODO custom field')
  assert.equal(f['__TODO_CF_EPIC_LINK__'], 'PROJ-450', 'epic link set for non-epics')
})

test('compiler: transition is the LAST call of its group; skips are reported with reasons', () => {
  const { ops, skipped } = compileRow({
    ...baseInput,
    row: {
      ...baseRow, issueKey: 'PROJ-460', stage: 'in_progress', dirty: 1, dirtyFields: ['links'],
      values: { links: [{ type: 'gerrit', url: 'https://gerrit/c/1' }] },
      predecessors: [{ issueKey: 'PROJ-459', serial: 3, type: 'SS', lag: 2 }],
    },
  })
  const t = ops.find(o => o.op === 'transition')
  assert.ok(t, 'stage → transition call')
  assert.equal(t.seq, Math.max(...ops.map(o => o.seq)), 'transition replays last')
  assert.match(JSON.stringify(t.body), /__TODO_TRANSITION_IN_PROGRESS__/)
  const predSkip = skipped.find(x => x.chia === 'predecessors')
  assert.ok(predSkip, 'default mapping skips predecessor mirroring')
  assert.match(predSkip.reason, /SS\/FF\/SF/, 'with the reason')
})

test('compiler: unchanged existing row emits no create/update; pending comments always post', () => {
  const { ops } = compileRow({
    ...baseInput,
    row: { ...baseRow, issueKey: 'PROJ-460', stage: 'to_start', dirty: 0 },
    pendingComments: ['standup: on track'],
  })
  assert.ok(!ops.some(o => o.op === 'create' || o.op === 'update'), 'nothing dirty → no issue write')
  const c = ops.find(o => o.op === 'comment')
  assert.equal(c.body.body, 'standup: on track')
  assert.equal(c.path, '/rest/api/2/issue/PROJ-460/comment')
})

test('requiredFieldsFor: mapping flags + per-level override replacement', () => {
  assert.deepEqual(requiredFieldsFor('task', MAPPING), ['summary'], 'lenient default: only summary')
  const custom = [...MAPPING.map(r => r.chia === 'priority' ? { ...r, required: ['task', 'subtask'] } : r)]
  assert.deepEqual(requiredFieldsFor('task', custom).sort(), ['priority', 'summary'])
  assert.deepEqual(requiredFieldsFor('feat', custom), ['summary'], 'level-scoped requirement')
  assert.deepEqual(requiredFieldsFor('task', custom, { task: ['owner'] }), ['owner'], 'override replaces the level')
  assert.deepEqual(requiredFieldsFor('feat', custom, { task: ['owner'] }), ['summary'], 'other levels untouched')
})

/* ================= Part 2: enforcement over the API ================= */

const PORT = 9740 + (process.pid % 200)
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'chia-mapping-test-'))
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
  return { status: res.status, json }
}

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
  const login = await fetch(BASE + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'panacea', password: 'panacea' }),
  })
  adminCookie = (login.headers.get('set-cookie') || '').split(';')[0]
})

after(() => {
  server?.kill('SIGTERM')
  rmSync(dataDir, { recursive: true, force: true })
})

test('GET /api/push/mapping exposes the contract; GET /api/required-fields the effective rules', async () => {
  const m = await api('/api/push/mapping')
  assert.equal(m.status, 200)
  assert.ok(m.json.rules.length > 10)
  const design = m.json.rules.find(r => r.chia === 'links' && r.linkType === 'design')
  assert.equal(design.to.kind, 'comment', 'epic design docs → comment')
  assert.ok(m.json.legend.skip, 'legend explains each target kind')

  const rf = await api('/api/required-fields')
  assert.equal(rf.status, 200)
  assert.deepEqual(rf.json.requiredFields.task, [], 'lenient defaults (summary is structural)')
})

test('admin override makes a field mandatory; creation without it is refused, with it succeeds', async () => {
  const boot = (await api('/api/app/bootstrap')).json
  const sheet = boot.sheets[0]
  const rows = (await api(`/api/sheets/${sheet.id}/rows`)).json.rows
  const feat = rows.find(r => r.level === 'feat')

  const put = await api('/api/admin/required-fields', {
    method: 'PUT', admin: true, body: { override: { task: ['priority', 'owner'] } },
  })
  assert.equal(put.status, 200)

  const refused = await api('/api/rows', {
    method: 'POST',
    body: { sheetId: sheet.id, parentRowId: feat.id, level: 'task', summary: 'no mandatory fields' },
  })
  assert.equal(refused.status, 400)
  assert.equal(refused.json.error.code, 'missing_required')
  assert.deepEqual(refused.json.error.missing.sort(), ['owner', 'priority'], 'names exactly what is missing')

  const partial = await api('/api/rows', {
    method: 'POST',
    body: { sheetId: sheet.id, parentRowId: feat.id, level: 'task', summary: 'half filled', fields: { priority: 'High' } },
  })
  assert.equal(partial.status, 400)
  assert.deepEqual(partial.json.error.missing, ['owner'], 'partial fill still refused')

  const ok = await api('/api/rows', {
    method: 'POST',
    body: {
      sheetId: sheet.id, parentRowId: feat.id, level: 'task', summary: 'fully filled',
      fields: { priority: 'High', owner: { name: 'asharma', displayName: 'A. Sharma' } },
    },
  })
  assert.equal(ok.status, 200, 'save works once mandatory fields are filled')
  const fresh = (await api(`/api/sheets/${sheet.id}/rows`)).json.rows.find(r => r.summary === 'fully filled')
  assert.equal(fresh.values.priority.value, 'High', 'creation fields stored as cells')
  assert.equal(fresh.values.owner.name, 'asharma')

  // FEAT untouched by the task-level override
  const featOk = await api('/api/rows', {
    method: 'POST',
    body: { sheetId: sheet.id, parentRowId: rows.find(r => r.level === 'epic').id, level: 'feat', summary: 'feat needs nothing extra' },
  })
  assert.equal(featOk.status, 200)

  // bootstrap exposes the effective requirement to the UI
  const boot2 = (await api('/api/app/bootstrap')).json
  assert.deepEqual(boot2.requiredFields.task.sort(), ['owner', 'priority'])

  // clear the override
  const clear = await api('/api/admin/required-fields', { method: 'PUT', admin: true, body: { override: null } })
  assert.equal(clear.status, 200)
  assert.deepEqual((await api('/api/required-fields')).json.requiredFields.task, [])
})

test('inheritable required fields are satisfied by the epic (component inherits)', async () => {
  const boot = (await api('/api/app/bootstrap')).json
  const sheet = boot.sheets[0] // demo epic carries component Auth
  const rows = (await api(`/api/sheets/${sheet.id}/rows`)).json.rows
  const feat = rows.find(r => r.level === 'feat')
  await api('/api/admin/required-fields', { method: 'PUT', admin: true, body: { override: { task: ['component'] } } })
  const ok = await api('/api/rows', {
    method: 'POST',
    body: { sheetId: sheet.id, parentRowId: feat.id, level: 'task', summary: 'component inherited' },
  })
  assert.equal(ok.status, 200, 'epic-provided component satisfies the requirement')
  await api('/api/admin/required-fields', { method: 'PUT', admin: true, body: { override: null } })
})

test('required-fields override validates levels and field keys', async () => {
  const badLevel = await api('/api/admin/required-fields', { method: 'PUT', admin: true, body: { override: { story: ['priority'] } } })
  assert.equal(badLevel.status, 400)
  const badKey = await api('/api/admin/required-fields', { method: 'PUT', admin: true, body: { override: { task: ['nonexistent_xyz'] } } })
  assert.equal(badKey.status, 400)
  assert.equal((await api('/api/admin/required-fields')).status, 401, 'admin-gated')
})

test('payloads: groups make multi-call expansion explicit (create task + link = 2 calls)', async () => {
  const boot = (await api('/api/app/bootstrap')).json
  const sheet = boot.sheets[0]
  const rows = (await api(`/api/sheets/${sheet.id}/rows`)).json.rows
  const feat = rows.find(r => r.level === 'feat')
  const mk = await api('/api/rows', {
    method: 'POST',
    body: { sheetId: sheet.id, parentRowId: feat.id, level: 'task', summary: 'payload grouping test' },
  })
  const id = mk.json.row?.id ?? mk.json.id ?? mk.json.rowId
  await api(`/api/rows/${id}/links`, { method: 'POST', body: { type: 'pr', url: 'https://github.com/x/pull/9' } })

  const p = await api(`/api/push/payloads?rowId=${id}`)
  assert.equal(p.status, 200)
  const group = p.json.groups.find(g => g.rowId === id)
  assert.ok(group.calls >= 2, `one Chia row → ${group.calls} Jira calls`)
  const groupOps = p.json.operations.filter(o => o.group === group.group).sort((a, b) => a.seq - b.seq)
  assert.equal(groupOps[0].op, 'create', 'create first')
  assert.ok(groupOps.some(o => o.op === 'comment' && /pull\/9/.test(JSON.stringify(o.body))), 'link rides as the comment call')
  assert.ok(Array.isArray(p.json.skipped), 'skip report present')
})

/* ================= Part 3: more compiler edges ================= */

test('compiler: FEAT duration is skipped with the rollup reason; feat body has no reviewer', () => {
  const { ops, skipped } = compileRow({
    ...baseInput,
    row: {
      ...baseRow, level: 'feat', start: '2026-12-07', end: '2026-12-11',
      values: { reviewer: { name: 'rev' } }, // task-only rule — no feat mapping
    },
  })
  const create = ops.find(o => o.op === 'create')
  assert.ok(!('__TODO_CF_REVIEWER__' in create.body.fields), 'reviewer has no FEAT rule → not in body')
  assert.ok(skipped.some(x => x.chia === 'duration' && /derived from its children/.test(x.reason)))
})

test('compiler: flipping predecessors to issuelink emits one POST /issueLink per edge', () => {
  const custom = MAPPING.map(r => r.chia === 'predecessors'
    ? { ...r, to: { kind: 'issuelink', linkType: 'Blocks' } } : r)
  const { ops } = compileRow({
    ...baseInput, mapping: custom,
    row: {
      ...baseRow, issueKey: 'PROJ-470', dirty: 1, dirtyFields: [],
      predecessors: [
        { issueKey: 'PROJ-459', serial: 3, type: 'FS', lag: 0 },
        { issueKey: null, serial: 5, type: 'SS', lag: 2 },
      ],
    },
  })
  const links = ops.filter(o => o.op === 'issuelink')
  assert.equal(links.length, 2, 'one call per predecessor')
  assert.equal(links[0].path, '/rest/api/2/issueLink')
  assert.deepEqual(links[0].body.type, { name: 'Blocks' })
  assert.equal(links[0].body.inwardIssue.key, 'PROJ-459')
  assert.equal(links[1].body.inwardIssue.key, '__TODO_KEY_OF_SERIAL_5__', 'unsynced predecessor flagged')
  assert.match(links[1].note, /SS\+2d/, 'lossy mirror is called out')
})

test('compiler: a link whose field is not configured is posted as a comment', () => {
  const custom = MAPPING.map(r => (r.chia === 'links' && r.linkType === 'design')
    ? { ...r, to: { kind: 'customfield', id: '__TODO_CF_PRD_LINK__' } } : r)
  const { ops } = compileRow({
    ...baseInput, mapping: custom,
    row: {
      ...baseRow, level: 'epic', issueKey: 'PROJ-450', dirty: 1, dirtyFields: ['links'],
      values: { links: [{ type: 'design', url: 'https://docs/prd' }] },
    },
  })
  const comment = ops.find(o => o.op === 'comment' && o.chiaFields.includes('links(design)'))
  assert.ok(comment, 'unresolved field falls back to a comment')
  assert.equal(comment.body.body, 'Design doc / PRD: https://docs/prd')
  assert.ok(!ops.some(o => o.chiaFields?.includes('links(design)') && o.op === 'update'), 'placeholder field is not written')
})

test('compiler: a link with a real custom field is a PUT, not a comment', () => {
  const custom = MAPPING.map(r => (r.chia === 'links' && r.linkType === 'design')
    ? { ...r, to: { kind: 'customfield', id: 'customfield_10999' } } : r)
  const { ops } = compileRow({
    ...baseInput, mapping: custom,
    row: {
      ...baseRow, level: 'epic', issueKey: 'PROJ-450', dirty: 1, dirtyFields: ['links'],
      values: { links: [{ type: 'design', url: 'https://docs/prd' }] },
    },
  })
  const put = ops.find(o => o.op === 'update' && o.chiaFields.includes('links(design)'))
  assert.ok(put, 'design link → field update call')
  assert.equal(put.body.fields['customfield_10999'], 'https://docs/prd')
  assert.ok(!ops.some(o => o.op === 'comment' && o.chiaFields.includes('links(design)')), 'no comment when the field exists')
})

test('compiler: co-owner (no Jira field) rides as its own comment call', () => {
  const { ops } = compileRow({
    ...baseInput,
    row: { ...baseRow, values: { co_owner: { name: 'bpatel', displayName: 'B. Patel' } } },
  })
  const c = ops.find(o => o.op === 'comment' && o.chiaFields.includes('co_owner'))
  assert.ok(c, 'co_owner → comment')
  assert.equal(c.body.body, 'Co-owner: B. Patel')
})

test('compiler: label templates hyphenate whitespace (Jira rejects spaces in labels)', () => {
  const { ops } = compileRow({
    ...baseInput,
    row: { ...baseRow, values: { subcomponent: { value: 'Core Auth' } } },
  })
  const f = ops.find(o => o.op === 'create').body.fields
  assert.ok(f.labels.includes('sub-Core-Auth'), 'space → hyphen inside the generated label')
})

test('compiler: update body is lean — fields only, no project/issuetype/epic plumbing', () => {
  const { ops } = compileRow({
    ...baseInput,
    row: { ...baseRow, issueKey: 'PROJ-460', dirty: 1, dirtyFields: ['priority'], values: { priority: { value: 'Low' } } },
  })
  const upd = ops.find(o => o.op === 'update')
  assert.equal(upd.method, 'PUT')
  assert.equal(upd.path, '/rest/api/2/issue/PROJ-460')
  assert.ok(!('project' in upd.body.fields) && !('issuetype' in upd.body.fields))
  assert.ok(!('__TODO_CF_EPIC_LINK__' in upd.body.fields), 'epic link only on create')
})

test('compiler: epic create sets Epic Name, never Epic Link', () => {
  const { ops } = compileRow({
    ...baseInput,
    row: { ...baseRow, level: 'epic', issueKey: null },
  })
  const f = ops.find(o => o.op === 'create').body.fields
  assert.equal(f['__TODO_CF_EPIC_NAME__'], 'Build the thing')
  assert.ok(!('__TODO_CF_EPIC_LINK__' in f), 'an epic does not link to itself')
})

test('compiler: template fill drops unknown slots to empty, never "{undefined}"', () => {
  const custom = MAPPING.map(r => (r.chia === 'links' && !r.linkType)
    ? { ...r, to: { kind: 'comment', template: '{type}: {url} {nonexistent}' } } : r)
  const { ops } = compileRow({
    ...baseInput, mapping: custom,
    row: { ...baseRow, values: { links: [{ type: 'pr', url: 'https://x' }] } },
  })
  const c = ops.find(o => o.op === 'comment')
  assert.equal(c.body.body, 'pr: https://x ')
  assert.ok(!c.body.body.includes('undefined'))
})

test('requiredFieldsFor: required:true on an unscoped rule applies to any level asked', () => {
  const rules = [{ chia: 'owner', to: { kind: 'namefield', id: 'assignee' }, required: true }]
  assert.deepEqual(requiredFieldsFor('task', rules), ['owner'])
  assert.deepEqual(requiredFieldsFor('epic', rules), ['owner'])
})

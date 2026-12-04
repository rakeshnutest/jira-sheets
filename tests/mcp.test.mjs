/**
 * MCP suite — exercises both transports against one throwaway Chia server:
 *   - HTTP:  POST /mcp (streamable-HTTP, stateless)
 *   - stdio: src/mcp/server.ts spawned with CHIA_URL pointing at the same app
 *
 * Run: npm test
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const PORT = 9530 + (process.pid % 200)
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'chia-mcp-test-'))
let server, stdio, stdioLines

const NODE_ARGS = ['--no-warnings=ExperimentalWarning', '--experimental-strip-types']

async function httpRpc(message) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message),
  })
  return { status: res.status, json: res.status === 202 ? null : await res.json() }
}

let stdioId = 0
function stdioRpc(method, params) {
  const id = ++stdioId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stdio timeout on ${method}`)), 10_000)
    const onLine = (line) => {
      try {
        const msg = JSON.parse(line)
        if (msg.id === id) {
          clearTimeout(timer)
          stdioLines.off('line', onLine)
          resolve(msg)
        }
      } catch { /* ignore non-JSON */ }
    }
    stdioLines.on('line', onLine)
    stdio.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}

before(async () => {
  server = spawn(process.execPath, [...NODE_ARGS, 'src/server/index.ts'], {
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
  await fetch(BASE + '/api/setup/skip', { method: 'POST' })

  stdio = spawn(process.execPath, [...NODE_ARGS, 'src/mcp/server.ts'], {
    env: { ...process.env, CHIA_URL: BASE },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  stdioLines = createInterface({ input: stdio.stdout, terminal: false })
})

after(() => {
  stdio?.kill('SIGTERM')
  server?.kill('SIGTERM')
  rmSync(dataDir, { recursive: true, force: true })
})

/* ---------------- HTTP transport ---------------- */

test('HTTP: initialize handshake', async () => {
  const r = await httpRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })
  assert.equal(r.status, 200)
  assert.equal(r.json.result.serverInfo.name, 'chia')
  assert.ok(r.json.result.capabilities.tools, 'declares tool capability')
  assert.ok(r.json.result.instructions.includes('list_sheets'))
})

test('HTTP: notifications get 202 and no body', async () => {
  const r = await httpRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(r.status, 202)
})

test('HTTP: tools/list exposes the full registry with schemas', async () => {
  const r = await httpRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const tools = r.json.result.tools
  assert.ok(tools.length >= 30, `full tool set (got ${tools.length})`)
  const names = tools.map(t => t.name)
  for (const t of ['list_sheets', 'get_rows', 'create_row', 'set_stage', 'set_commit', 'add_dependency',
    'set_schedule', 'get_board', 'get_commit_board', 'get_gantt', 'export_data', 'get_jira_payloads',
    'add_comment', 'clear_comment_status', 'spawn_followups', 'set_labels', 'update_cell',
    'create_sheet', 'get_story', 'get_git_commits'])
    assert.ok(names.includes(t), `tool ${t}`)
  for (const t of tools) {
    assert.ok(t.description.length > 20, `${t.name} described`)
    assert.equal(t.inputSchema.type, 'object', `${t.name} has an object schema`)
  }
})

test('HTTP: tools/call list_sheets → get_rows → create_row round-trip', async () => {
  const sheetsRes = await httpRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sheets', arguments: {} } })
  const boot = JSON.parse(sheetsRes.json.result.content[0].text)
  assert.ok(boot.sheets.length >= 2)

  const rowsRes = await httpRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_rows', arguments: { sheetId: boot.sheets[0].id } } })
  const rows = JSON.parse(rowsRes.json.result.content[0].text).rows
  const feat = rows.find(r => r.level === 'feat')

  const mkRes = await httpRpc({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'create_row', arguments: { sheetId: boot.sheets[0].id, level: 'task', parentRowId: feat.id, summary: 'via MCP http' } },
  })
  assert.ok(!mkRes.json.result.isError, 'create succeeds')
  const after = await httpRpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_rows', arguments: { sheetId: boot.sheets[0].id } } })
  assert.ok(JSON.parse(after.json.result.content[0].text).rows.some(r => r.summary === 'via MCP http'))
})

test('HTTP: API errors surface as isError tool results, not protocol errors', async () => {
  const r = await httpRpc({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'get_rows', arguments: { sheetId: 999999 } },
  })
  assert.equal(r.status, 200)
  // nonexistent sheet returns empty rows (soft), so use a real failure: bad nesting
  const boot = JSON.parse((await httpRpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'list_sheets', arguments: {} } })).json.result.content[0].text)
  const rows = JSON.parse((await httpRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_rows', arguments: { sheetId: boot.sheets[0].id } } })).json.result.content[0].text).rows
  const feat = rows.find(x => x.level === 'feat')
  const bad = await httpRpc({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'create_row', arguments: { sheetId: boot.sheets[0].id, level: 'feat', parentRowId: feat.id, summary: 'nested feat' } },
  })
  assert.equal(bad.json.result.isError, true)
  assert.match(bad.json.result.content[0].text, /FEAT/i, 'the nesting message is passed through')
})

test('HTTP: unknown tool and unknown method are JSON-RPC errors', async () => {
  const t = await httpRpc({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'nope', arguments: {} } })
  assert.equal(t.json.error.code, -32602)
  const m = await httpRpc({ jsonrpc: '2.0', id: 12, method: 'resources/list' })
  assert.equal(m.json.error.code, -32601)
})

test('HTTP: GET /mcp is 405 (stateless, POST-only)', async () => {
  const res = await fetch(`${BASE}/mcp`)
  assert.equal(res.status, 405)
  assert.equal(res.headers.get('allow'), 'POST')
})

/* ---------------- stdio transport ---------------- */

test('stdio: initialize + tools/list + a live tool call', async () => {
  const init = await stdioRpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  assert.equal(init.result.serverInfo.name, 'chia')

  const list = await stdioRpc('tools/list')
  assert.ok(list.result.tools.length >= 30)

  const call = await stdioRpc('tools/call', { name: 'get_board', arguments: {} })
  const board = JSON.parse(call.result.content[0].text)
  assert.ok(Array.isArray(board.columns) && board.columns.length === 6, 'six kanban columns over stdio')
})

test('stdio and HTTP expose the identical tool registry', async () => {
  const viaStdio = (await stdioRpc('tools/list')).result.tools.map(t => t.name).sort()
  const viaHttp = (await httpRpc({ jsonrpc: '2.0', id: 13, method: 'tools/list' })).json.result.tools.map(t => t.name).sort()
  assert.deepEqual(viaStdio, viaHttp)
})

/* ---------------- Jira-key addressing ---------------- */

test('tools accept Jira keys everywhere: resolve, read, write, dependencies', async () => {
  // Find a real issue key from the demo data.
  const boot = JSON.parse((await httpRpc({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'list_sheets', arguments: {} } })).json.result.content[0].text)
  const rows = JSON.parse((await httpRpc({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'get_rows', arguments: { sheetId: boot.sheets[0].id } } })).json.result.content[0].text).rows
  const task = rows.find(r => r.level === 'task' && r.issueKey)
  assert.ok(task, 'demo has a keyed task')

  // resolve_key
  const res = JSON.parse((await httpRpc({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'resolve_key', arguments: { key: task.issueKey.toLowerCase() } } })).json.result.content[0].text)
  assert.equal(res.rowId, task.id, 'case-insensitive key resolves to the row')

  // read by key
  const gate = await httpRpc({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'get_close_gate', arguments: { key: task.issueKey } } })
  assert.ok(!gate.json.result.isError)
  assert.ok('pass' in JSON.parse(gate.json.result.content[0].text))

  // write by key
  const cm = await httpRpc({ jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'add_comment', arguments: { key: task.issueKey, body: 'commented via Jira key' } } })
  assert.ok(!cm.json.result.isError, 'comment by key succeeds')
  const back = JSON.parse((await httpRpc({ jsonrpc: '2.0', id: 25, method: 'tools/call', params: { name: 'get_comments', arguments: { key: task.issueKey } } })).json.result.content[0].text)
  assert.ok(back.comments.some(c => c.body === 'commented via Jira key'))

  // sheet by epic name / rows by sheet key
  const sheetRes = JSON.parse((await httpRpc({ jsonrpc: '2.0', id: 26, method: 'tools/call', params: { name: 'resolve_key', arguments: { key: boot.sheets[0].name } } })).json.result.content[0].text)
  assert.equal(sheetRes.kind, 'sheet')
  const rowsByKey = await httpRpc({ jsonrpc: '2.0', id: 27, method: 'tools/call', params: { name: 'get_rows', arguments: { key: boot.sheets[0].name } } })
  assert.ok(!rowsByKey.json.result.isError, 'get_rows by sheet name works')

  // dependency by keys: create two tasks via MCP, link them by key
  const feat = rows.find(r => r.level === 'feat')
  const mk = async (summary) => JSON.parse((await httpRpc({
    jsonrpc: '2.0', id: 28, method: 'tools/call',
    params: { name: 'create_row', arguments: { key: boot.sheets[0].name, level: 'task', parentRowId: feat.id, summary } },
  })).json.result.content[0].text)
  const a = await mk('key-dep pred'), b = await mk('key-dep succ')
  const fresh = JSON.parse((await httpRpc({ jsonrpc: '2.0', id: 29, method: 'tools/call', params: { name: 'get_rows', arguments: { sheetId: boot.sheets[0].id } } })).json.result.content[0].text).rows
  const [pa, pb] = ['key-dep pred', 'key-dep succ'].map(s => fresh.find(r => r.summary === s))
  const dep = await httpRpc({
    jsonrpc: '2.0', id: 30, method: 'tools/call',
    params: { name: 'add_dependency', arguments: { succKey: pb.issueKey ?? undefined, succRowId: pb.issueKey ? undefined : pb.id, predRowId: pa.id } },
  })
  assert.ok(!dep.json.result.isError, 'dependency with mixed id/key addressing')

  // bad key → readable isError, not a protocol error
  const bad = await httpRpc({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'get_comments', arguments: { key: 'PROJ-99999' } } })
  assert.equal(bad.json.result.isError, true)
  assert.match(bad.json.result.content[0].text, /Nothing matches/i)

  // omitting both id and key → helpful message
  const none = await httpRpc({ jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'get_comments', arguments: {} } })
  assert.equal(none.json.result.isError, true)
  assert.match(none.json.result.content[0].text, /rowId.*key|key.*rowId/i)
})

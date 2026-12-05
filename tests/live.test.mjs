/**
 * Live Jira apply + pull merge + git key matching.
 * The apply engine talks to a local HTTP fixture — no real network.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { replayGroups, mergePull, findPlaceholders } from '../src/server/jira/apply.ts'
import { extractIssueKeys } from '../src/server/gitkeys.ts'

function op(partial) {
  return {
    group: 'row:1', seq: 1, op: 'create', rowId: 1, key: null, summary: 'A',
    chiaFields: ['summary'], method: 'POST', path: '/rest/api/2/issue', body: { fields: { summary: 'A' } },
    ...partial,
  }
}

function listen(handler) {
  const server = createServer(handler)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      const transport = async (req) => {
        const res = await fetch(`http://127.0.0.1:${port}${req.path}`, {
          method: req.method,
          headers: { 'content-type': 'application/json' },
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
        })
        const text = await res.text()
        return { status: res.status, json: text ? JSON.parse(text) : null, retryAfterMs: undefined }
      }
      resolve({ server, transport, port })
    })
  })
}

test('replay: group order, {createdKey} substitution, later group still runs', async () => {
  const seen = []
  const { server, transport } = await listen((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push(req.method + ' ' + req.url)
      if (req.url === '/rest/api/2/issue' && req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ key: 'PROJ-9', id: '9' }))
        return
      }
      if (String(req.url).includes('NOPE')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errorMessages: ['bad group'] }))
        return
      }
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  try {
    const reports = await replayGroups([
      op({ group: 'row:2', rowId: 2, seq: 1, path: '/rest/api/2/issue/NOPE', method: 'PUT', op: 'update', key: 'NOPE' }),
      op({ group: 'row:1', rowId: 1, seq: 1 }),
      op({ group: 'row:1', rowId: 1, seq: 2, op: 'comment', method: 'POST', path: '/rest/api/2/issue/{createdKey}/comment', body: { body: 'hi' } }),
    ], { transport, delayMs: 0, backoffMs: 1, maxRetries: 0 })
    assert.equal(reports[0].group, 'row:2')
    assert.equal(reports[0].ok, false)
    assert.equal(reports[1].ok, true)
    assert.equal(reports[1].createdKey, 'PROJ-9')
    assert.ok(seen.includes('POST /rest/api/2/issue/PROJ-9/comment'), 'created key substituted before the follow-up')
  } finally {
    server.close()
  }
})

test('replay: conflict skips the write', async () => {
  const methods = []
  const { server, transport } = await listen((req, res) => {
    methods.push(req.method + ' ' + req.url.split('?')[0])
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ fields: { updated: '2026-12-05T12:00:00.000+0000' } }))
  })
  try {
    const reports = await replayGroups([
      op({ op: 'update', method: 'PUT', key: 'PROJ-1', path: '/rest/api/2/issue/PROJ-1', seq: 1 }),
      op({ op: 'comment', method: 'POST', key: 'PROJ-1', path: '/rest/api/2/issue/PROJ-1/comment', seq: 2, body: { body: 'x' } }),
    ], {
      transport, delayMs: 0, backoffMs: 1, maxRetries: 0,
      lastSyncAt: () => Date.parse('2026-12-01T00:00:00.000Z'),
    })
    assert.equal(reports[0].conflict, true)
    assert.equal(reports[0].ok, false)
    assert.deepEqual(methods, ['GET /rest/api/2/issue/PROJ-1'], 'no write after a newer remote timestamp')
  } finally {
    server.close()
  }
})

test('replay: 429 then success uses backoff and does not fail the group', async () => {
  let hits = 0
  const { server, transport } = await listen((_req, res) => {
    hits++
    if (hits === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
      res.end(JSON.stringify({ errorMessages: ['slow down'] }))
      return
    }
    res.writeHead(201, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ key: 'PROJ-3' }))
  })
  try {
    const reports = await replayGroups([op({})], { transport, delayMs: 0, backoffMs: 1, maxRetries: 2 })
    assert.equal(reports[0].ok, true)
    assert.equal(reports[0].createdKey, 'PROJ-3')
    assert.ok(hits >= 2, 'retried after 429')
  } finally {
    server.close()
  }
})

test('replay: unresolved __TODO__ fails the op by name and never calls Jira', async () => {
  let hits = 0
  const { server, transport } = await listen((_req, res) => {
    hits++
    res.writeHead(201)
    res.end('{}')
  })
  try {
    const reports = await replayGroups([
      op({ body: { fields: { issuetype: { id: '__TODO_ISSUETYPE_TASK__' } } } }),
    ], { transport, delayMs: 0, maxRetries: 0 })
    assert.equal(hits, 0)
    assert.match(reports[0].error, /__TODO_ISSUETYPE_TASK__/)
    assert.equal(reports[0].ok, false)
    assert.deepEqual(findPlaceholders('__TODO_CF_EPIC_LINK__'), ['__TODO_CF_EPIC_LINK__'])
  } finally {
    server.close()
  }
})

test('pull merge keeps dirty local text and adds remote labels and comments', () => {
  const merged = mergePull(
    {
      summary: 'local title', description: 'local', labels: ['keep'], stage: 'to_start',
      dirtyFields: ['labels'], textDirty: true,
    },
    {
      summary: 'remote title', description: 'remote', labels: ['from-jira'], statusName: 'In Progress',
      updated: '2026-12-05T00:00:00.000Z',
      comments: [{ id: '9', author: 'ada', authorDisplay: 'Ada', body: 'note', created: '2026-12-05T00:00:00.000Z' }],
    },
  )
  assert.equal(merged.summary, undefined, 'dirty summary is not overwritten')
  assert.ok(merged.skipped.includes('summary'))
  assert.ok(merged.skipped.includes('labels'))
  assert.equal(merged.labels, undefined)
  assert.equal(merged.stage, 'in_progress')
  assert.equal(merged.comments.length, 1)
  assert.equal(merged.comments[0].author, 'ada')
})

test('git key matching reads messages, branch names and PR titles', () => {
  assert.deepEqual(
    extractIssueKeys('Fix PROJ-12 today', 'feature/ENG-99-retry', 'PR: FEAT-3 follow up'),
    ['PROJ-12', 'ENG-99', 'FEAT-3'],
  )
  assert.deepEqual(extractIssueKeys('no key here', null), [])
})

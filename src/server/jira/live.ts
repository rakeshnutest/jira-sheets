/**
 * Live Jira apply + pull. Demo mode never reaches this module's routes.
 * Tokens stay inside the credential module; this file only sees them long
 * enough to build one Authorization header, and registers them for redaction
 * via credsFromDb → readToken.
 */

import { createHash } from 'node:crypto'
import { all, get, run, tx, now } from '../db/index.ts'
import { status } from './credential.ts'
import { credsFromDb } from './client.ts'
import { replayGroups, mergePull, type GroupReport, type Transport } from './apply.ts'
import { applyJiraDates, jiraEtaField, jiraStartDay } from './epictree.ts'
import { linkDelivery, renderComment } from './compile.ts'
import { MAPPING } from '../../../config/jira.mapping.ts'
import { recompute } from '../schedule.ts'
import { log } from '../log.ts'
import type { JiraOp } from './compile.ts'

export function jiraReady(): boolean {
  const s = status()
  return s.configured && s.verifiedAt != null
}

/** Rows a live push should send. `whereSql` is an internal predicate on `r`, not user text. */
export function pendingPushIds(whereSql = '1=1', args: unknown[] = []): number[] {
  return all<{ id: number }>(
    `SELECT DISTINCT r.id FROM row r
       LEFT JOIN cell c ON c.row_id = r.id AND c.dirty = 1
      WHERE ${whereSql} AND r.deleted_at IS NULL AND r.issue_key IS NOT NULL
        AND (
          c.row_id IS NOT NULL
          OR r.sync_state = 'local'
          OR EXISTS (SELECT 1 FROM comment cm WHERE cm.row_id = r.id AND cm.post_state = 'pending')
          OR EXISTS (
            SELECT 1 FROM cell cx
            JOIN field_def fx ON fx.id = cx.field_id
            WHERE cx.row_id = r.id AND fx.key = 'co_owner' AND cx.value IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM comment cm WHERE cm.row_id = r.id AND instr(cm.body, 'Co-owner:') > 0
              )
          )
        )`,
    ...args,
  ).map((r) => r.id)
}

function authHeader(): string {
  const c = credsFromDb()
  if (c.authKind === 'basic') {
    return 'Basic ' + Buffer.from(`${c.basicUsername ?? ''}:${c.token}`).toString('base64')
  }
  return `Bearer ${c.token}`
}

/** Issue edits stay silent unless this is set. Jira's default for PUT is notifyUsers=false. */
function issueWritePath(issueKey: string): string {
  return `/rest/api/2/issue/${encodeURIComponent(issueKey)}?notifyUsers=true`
}

/** Email the assignee, reporter, and watchers. A comment created over REST does not always do this. */
async function notifyIssue(transport: Transport, issueKey: string, text: string) {
  const plain = text.replace(/\s+/g, ' ').trim().slice(0, 2000)
  try {
    await transport({
      method: 'POST',
      path: `/rest/api/2/issue/${encodeURIComponent(issueKey)}/notify`,
      body: {
        subject: `${issueKey} was updated`,
        textBody: plain,
        to: { reporter: true, assignee: true, watchers: true },
      },
    })
  } catch { /* the comment is already in Jira; a missed mail must not post it again */ }
}

export function jiraTransport(): Transport {
  const c = credsFromDb()
  return async (req) => {
    const url = c.baseUrl.replace(/\/+$/, '') + req.path
    const started = Date.now()
    const res = await fetch(url, {
      method: req.method,
      headers: {
        authorization: authHeader(),
        accept: 'application/json',
        'content-type': 'application/json',
        'x-atlassian-token': 'no-check',
        'user-agent': 'JiraSheets/0.1',
      },
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
    })
    const text = await res.text()
    let json: unknown = null
    try { json = text ? JSON.parse(text) : null } catch { json = { raw: text.slice(0, 200) } }
    const retryAfter = res.headers.get('retry-after')
    run(
      `INSERT INTO sync_log (scope,target,direction,http_method,http_path,http_status,started_at,finished_at,outcome,error)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      'jira', req.path, req.method === 'GET' ? 'pull' : 'push', req.method,
      req.path, res.status, started, now(), res.ok ? 'ok' : 'error',
      res.ok ? null : text.slice(0, 300),
    )
    return {
      status: res.status,
      json,
      retryAfterMs: retryAfter ? Number(retryAfter) * 1000 : undefined,
    }
  }
}

function recordOutbox(op: JiraOp, report: GroupReport, outcomeStatus: string, error: string | null) {
  const sheet = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', op.rowId)
  const key = createHash('sha256').update(`${op.group}:${op.seq}:${op.method}:${op.path}`).digest('hex').slice(0, 40)
  run(
    `INSERT INTO outbox (row_id, sheet_id, kind, payload, idempotency_key, status, attempts, next_attempt_at, last_error, created_at)
     VALUES (?,?,?,?,?,?,1,?,?,?)
     ON CONFLICT(idempotency_key) DO UPDATE SET status=excluded.status, last_error=excluded.last_error, attempts=outbox.attempts+1`,
    op.rowId, sheet?.sheet_id ?? null, op.op, JSON.stringify({ method: op.method, path: op.path, body: op.body }),
    key, outcomeStatus, now(), error, now(),
  )
}

export async function applyOps(ops: JiraOp[], transport: Transport = jiraTransport()): Promise<{
  ok: boolean
  groups: GroupReport[]
  applied: number
  failed: number
  conflicts: number
}> {
  const reports = await replayGroups(ops, {
    transport,
    delayMs: 40,
    lastSyncAt: (rowId) => get<{ remote_updated_at: number | null }>('SELECT remote_updated_at FROM row WHERE id=?', rowId)?.remote_updated_at ?? null,
  })
  let applied = 0, failed = 0, conflicts = 0
  for (const report of reports) {
    const groupOps = ops.filter((o) => o.group === report.group)
    tx(() => {
      for (const op of groupOps) {
        const outcome = report.outcomes.find((o) => o.seq === op.seq)
        const statusName = report.ok ? 'done' : outcome?.ok ? 'done' : 'failed'
        recordOutbox(op, report, statusName, outcome?.error ?? report.error)
      }
      if (report.createdKey) {
        run('UPDATE row SET issue_key=?, updated_at=? WHERE id=? AND (issue_key IS NULL OR issue_key=?)',
          report.createdKey, now(), report.rowId, report.createdKey)
      }
      if (report.ok) {
        run('UPDATE cell SET dirty=0, remote_value=value WHERE row_id=?', report.rowId)
        run(
          `UPDATE row SET sync_state='synced', sync_error=NULL, remote_updated_at=?, updated_at=? WHERE id=?`,
          now(), now(), report.rowId,
        )
        run("UPDATE comment SET post_state='synced' WHERE row_id=? AND post_state='pending'", report.rowId)
        applied++
      } else {
        run(
          `UPDATE row SET sync_state=?, sync_error=?, updated_at=? WHERE id=?`,
          report.conflict ? 'conflict' : 'error', report.error, now(), report.rowId,
        )
        if (report.conflict) conflicts++
        else failed++
      }
    })
  }
  return { ok: failed === 0 && conflicts === 0, groups: reports, applied, failed, conflicts }
}

type Issue = {
  key: string
  fields: {
    summary?: string
    description?: string | null
    labels?: string[]
    updated?: string
    status?: { name?: string }
    duedate?: string | null
    resolutiondate?: string | null
    customfield_43377?: string | null
    customfield_15564?: string | null
    customfield_32461?: string | null
    comment?: { comments?: Array<{ id: string; body: string; created: string; author?: { name?: string; displayName?: string } }> }
  }
}

export async function pullIssues(rowIds: number[], transport: Transport = jiraTransport()): Promise<{
  pulled: number
  skipped: Array<{ rowId: number; fields: string[] }>
  errors: Array<{ rowId: number; error: string }>
}> {
  let pulled = 0
  const skipped: Array<{ rowId: number; fields: string[] }> = []
  const errors: Array<{ rowId: number; error: string }> = []
  for (const rowId of rowIds) {
    const row = get<{
      id: number; issue_key: string | null; summary: string; description: string | null
      stage: string | null; updated_at: number; remote_updated_at: number | null
    }>('SELECT id, issue_key, summary, description, stage, updated_at, remote_updated_at FROM row WHERE id=?', rowId)
    if (!row?.issue_key) continue
    const labels = all<{ name: string }>('SELECT name FROM row_label WHERE row_id=?', rowId).map((l) => l.name)
    const dirtyFields = all<{ key: string }>(
      `SELECT f.key FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=? AND c.dirty=1`, rowId,
    ).map((d) => d.key)
    const res = await transport({
      method: 'GET',
      path: `/rest/api/2/issue/${encodeURIComponent(row.issue_key)}?fields=summary,description,labels,status,duedate,resolutiondate,customfield_43377,customfield_15564,customfield_32461,updated,comment`,
    })
    if (res.status < 200 || res.status >= 300) {
      errors.push({ rowId, error: `Jira GET ${row.issue_key} → ${res.status}` })
      continue
    }
    const issue = res.json as Issue
    const textDirty = row.remote_updated_at != null && row.updated_at > row.remote_updated_at && dirtyFields.length > 0
    const merged = mergePull(
      {
        summary: row.summary,
        description: row.description,
        labels,
        stage: row.stage,
        dirtyFields,
        textDirty,
      },
      {
        summary: issue.fields?.summary,
        description: issue.fields?.description ?? null,
        labels: issue.fields?.labels ?? [],
        statusName: issue.fields?.status?.name ?? null,
        updated: issue.fields?.updated ?? null,
        comments: (issue.fields?.comment?.comments ?? []).map((c) => ({
          id: String(c.id),
          author: c.author?.name ?? '',
          authorDisplay: c.author?.displayName,
          body: c.body,
          created: c.created,
        })),
      },
    )
    tx(() => {
      if (merged.summary != null) run('UPDATE row SET summary=?, updated_at=? WHERE id=?', merged.summary, now(), rowId)
      if (merged.description !== undefined) run('UPDATE row SET description=?, updated_at=? WHERE id=?', merged.description, now(), rowId)
      if (merged.stage) {
        const cat = merged.stage === 'to_start' ? 'new' : merged.stage === 'done' || merged.stage.endsWith('done') ? 'done' : 'indeterminate'
        const remoteStatus = (issue.fields?.status?.name ?? '').trim()
        run('UPDATE row SET stage=?, status_name=?, status_category=?, updated_at=? WHERE id=?',
          merged.stage, remoteStatus || merged.stage.replace(/_/g, ' '), cat, now(), rowId)
      }
      applyJiraDates(
        rowId,
        issue.fields?.duedate ?? null,
        issue.fields?.resolutiondate ?? null,
        issue.fields?.status?.name ?? null,
        jiraStartDay(issue.fields),
        jiraEtaField(issue.fields),
      )
      if (merged.labels) {
        if (!merged.labels.length) {
          run('DELETE FROM row_label WHERE row_id=?', rowId)
        } else {
          run(
            `DELETE FROM row_label WHERE row_id=? AND name NOT IN (${merged.labels.map(() => '?').join(',')})`,
            rowId, ...merged.labels,
          )
          for (const name of merged.labels) {
            run('INSERT INTO row_label (row_id, name) VALUES (?,?) ON CONFLICT(row_id, name) DO NOTHING', rowId, name)
          }
        }
      }
      for (const c of merged.comments ?? []) {
        const created = Date.parse(c.created)
        run(
          `INSERT INTO comment (row_id, jira_comment_id, author_name, author_display, body, jira_created_at, post_state, created_at)
           VALUES (?,?,?,?,?,?, 'synced', ?)
           ON CONFLICT(jira_comment_id) DO NOTHING`,
          rowId, c.id, c.author || null, (c.authorDisplay ?? c.author) || null, c.body,
          Number.isFinite(created) ? created : now(), now(),
        )
      }
      if (merged.remoteUpdatedAt) {
        run('UPDATE row SET remote_updated_at=? WHERE id=?', merged.remoteUpdatedAt, rowId)
      }
      run("UPDATE row SET sync_state='synced', sync_error=NULL WHERE id=? AND sync_state!='conflict'", rowId)
    })
    if (merged.skipped.length) skipped.push({ rowId, fields: merged.skipped })
    pulled++
  }
  const books = new Set<number>()
  for (const rowId of rowIds) {
    const wb = get<{ workbook_id: number }>(
      'SELECT s.workbook_id FROM row r JOIN sheet s ON s.id=r.sheet_id WHERE r.id=?', rowId,
    )
    if (wb) books.add(wb.workbook_id)
  }
  for (const id of books) {
    try { recompute(id) } catch { /* an undated row stays undated */ }
  }
  return { pulled, skipped, errors }
}

const STATUS_FOR_STAGE: Record<string, string> = {
  to_start: 'Open',
  in_progress: 'In Progress',
  done: 'Resolved',
  testing_pending: 'Need Info',
  testing_done: 'Resolved',
  automation_done: 'Resolved',
}

/** Move one issue to a named status. A missing transition is reported, not thrown. */
export async function transitionIssue(
  issueKey: string,
  statusName: string,
  transport: Transport = jiraTransport(),
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const cur = await transport({
    method: 'GET',
    path: `/rest/api/2/issue/${encodeURIComponent(issueKey)}?fields=status,labels,summary,components,issuetype`,
  })
  if (cur.status < 200 || cur.status >= 300) return { ok: false, error: `Jira ${cur.status} reading ${issueKey}` }
  const fields = (cur.json as { fields?: {
    status?: { name?: string }
    labels?: string[]
    summary?: string
    issuetype?: { name?: string }
    components?: Array<{ name?: string }>
  } } | null)?.fields
  const blob = [
    fields?.summary ?? '',
    fields?.issuetype?.name ?? '',
    ...(fields?.labels ?? []),
    ...(fields?.components ?? []).map((c) => c.name ?? ''),
  ].join(' ')
  if (/on-?call/i.test(blob)) return { ok: true, skipped: true }
  const remote = fields?.status?.name ?? ''
  if (remote.toLowerCase() === statusName.toLowerCase()) return { ok: true, skipped: true }
  const tr = await transport({
    method: 'GET',
    path: `/rest/api/2/issue/${encodeURIComponent(issueKey)}/transitions`,
  })
  const list = (tr.json as { transitions?: Array<{ id: string; name?: string; to?: { name?: string } }> } | null)?.transitions ?? []
  const hit = list.find((t) => (t.to?.name ?? '').toLowerCase() === statusName.toLowerCase())
  if (!hit) return { ok: false, error: `${issueKey} has no transition to ${statusName} (it is ${remote || 'unknown'})` }
  const moved = await transport({
    method: 'POST',
    path: `/rest/api/2/issue/${encodeURIComponent(issueKey)}/transitions`,
    body: { transition: { id: hit.id } },
  })
  if (moved.status < 200 || moved.status >= 300) return { ok: false, error: `Jira transition ${issueKey} → ${moved.status}` }
  return { ok: true }
}

function desiredStatus(statusName: string | null, stage: string | null): string | null {
  const n = (statusName ?? '').trim()
  if (n && !/^(to start|in progress|done|testing pending|testing done|automation done)$/i.test(n)) return n
  return stage ? STATUS_FOR_STAGE[stage] ?? null : null
}

function cellRaw(rowId: number, key: string): string | null {
  return get<{ value: string | null }>(
    'SELECT c.value AS value FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=? AND f.key=?',
    rowId, key,
  )?.value ?? null
}

function personLine(raw: string | null): string | null {
  if (!raw) return null
  try {
    const o = JSON.parse(raw) as { displayName?: string; name?: string }
    return o.displayName || o.name || null
  } catch { return raw }
}

function commentHas(rowId: number, needle: string): boolean {
  return !!get(
    'SELECT 1 AS hit FROM comment WHERE row_id=? AND instr(body, ?) > 0',
    rowId, needle,
  )
}

/** Post the line when it changed, or when it was never written to Jira. */
function noteLine(rowId: number, dirty: Set<string>, key: string, label: string, current: string | null): string | null {
  if (current) {
    const line = `${label}: ${current}`
    if (dirty.has(key) || !commentHas(rowId, line)) return line
    return null
  }
  if (dirty.has(key) && !commentHas(rowId, `${label}: cleared`)) return `${label}: cleared`
  return null
}

/** Jira stores one assignee. Everything else Chia tracks is posted as one comment. */
function jiraAside(rowId: number, dirty: Set<string>): string | null {
  const lines: string[] = []
  const co = noteLine(rowId, dirty, 'co_owner', 'Co-owner', personLine(cellRaw(rowId, 'co_owner')))
  if (co) lines.push(co)
  const reviewer = noteLine(rowId, dirty, 'reviewer', 'Reviewer', personLine(cellRaw(rowId, 'reviewer')))
  if (reviewer) lines.push(reviewer)
  const depTouch = get(
    `SELECT 1 AS hit FROM audit_log
      WHERE object_type='row' AND object_id=? AND action LIKE 'dependency.%'
        AND at > COALESCE((SELECT remote_updated_at FROM row WHERE id=?), 0)`,
    String(rowId), rowId,
  )
  if (depTouch) {
    const preds = all<{ issue_key: string | null; serial: number | null; dep_type: string; lag: number }>(
      `SELECT r.issue_key, r.serial, d.dep_type, d.lag
         FROM row_dependency d JOIN row r ON r.id=d.pred_row_id
        WHERE d.succ_row_id=? ORDER BY r.issue_key`,
      rowId,
    )
    const text = preds.map((p) => {
      const name = p.issue_key ?? `#${p.serial ?? '?'}`
      const lag = p.lag ? ` +${p.lag}d` : ''
      return `${name} (${p.dep_type}${lag})`
    }).join(', ')
    lines.push(text ? `Predecessors: ${text}` : 'Predecessors: cleared')
  }
  if (!lines.length) return null
  return ['Chia — not a native Jira field:', ...lines].join('\n')
}

/** `<Reliability>: summary`. Empty KPI leaves the summary as written. */
function summaryWithKpi(summary: string, raw: string | null): string {
  const bare = summary.replace(/^(<[^>\n]+>:\s*)+/, '')
  if (!raw) return bare
  let names: string[] = []
  try {
    const list = JSON.parse(raw) as Array<{ value?: string; id?: string }>
    names = list.map((x) => (x.value || x.id || '').trim()).filter(Boolean)
  } catch { names = [] }
  return names.length ? `<${names.join(', ')}>: ${bare}` : bare
}

/** Send local edits on issues that already exist in Jira. Skips unresolved __TODO__ placeholders. */
export async function pushFields(rowIds: number[], transport: Transport = jiraTransport()): Promise<{
  pushed: number
  failed: number
  errors: Array<{ rowId: number; error: string }>
}> {
  let pushed = 0
  const errors: Array<{ rowId: number; error: string }> = []
  for (const rowId of rowIds) {
    try {
    const row = get<{
      id: number; issue_key: string; level: string; summary: string; description: string | null
      stage: string | null; status_name: string | null
      computed_end: string | null; schedule_mode: string | null
      constraint_kind: string | null; constraint_date: string | null
    }>(
      `SELECT id, issue_key, level, summary, description, stage, status_name, computed_end, schedule_mode,
              constraint_kind, constraint_date
         FROM row WHERE id=? AND issue_key IS NOT NULL AND deleted_at IS NULL`,
      rowId,
    )
    if (!row) continue
    const owner = get<{ value: string | null }>(
      `SELECT c.value FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=? AND f.key='owner'`, rowId,
    )
    const pri = get<{ value: string | null }>(
      `SELECT c.value FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=? AND f.key='priority'`, rowId,
    )
    const labels = all<{ name: string }>('SELECT name FROM row_label WHERE row_id=? ORDER BY name', rowId).map((l) => l.name)
    const dirty = new Set(all<{ key: string }>(
      'SELECT f.key AS key FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=? AND c.dirty=1',
      rowId,
    ).map((r) => r.key))
    const fields: Record<string, unknown> = {
      summary: summaryWithKpi(row.summary, cellRaw(rowId, 'kpi_alignment')),
      description: row.description ?? '',
      labels,
    }
    if (owner?.value) {
      try {
        const o = JSON.parse(owner.value) as { name?: string }
        if (o.name) fields.assignee = { name: o.name }
      } catch { /* a bad owner cell must not stop the rest of the push */ }
    } else if (dirty.has('owner')) {
      fields.assignee = null
    }
    const aside = jiraAside(rowId, dirty)
    if (pri?.value) {
      try {
        const p = JSON.parse(pri.value) as { value?: string; name?: string }
        const name = p.value || p.name
        if (name) fields.priority = { name }
      } catch { /* same for priority */ }
    }
    if (row.schedule_mode === 'manual' && row.computed_end) fields.duedate = row.computed_end
    else if (row.schedule_mode === 'auto' && row.constraint_kind === 'fixed' && !row.constraint_date) fields.duedate = null
    const put = await transport({ method: 'PUT', path: issueWritePath(row.issue_key), body: { fields } })
    const putOk = put.status >= 200 && put.status < 300
    if (!putOk) {
      errors.push({ rowId, error: `Jira PUT ${row.issue_key} → ${put.status}` })
      run(`UPDATE row SET sync_state='local', sync_error=?, updated_at=? WHERE id=?`, `PUT ${put.status}`, now(), rowId)
    }
    let statusOk = true
    const want = putOk ? desiredStatus(row.status_name, row.stage) : null
    if (want) {
      const cur = await transport({
        method: 'GET',
        path: `/rest/api/2/issue/${encodeURIComponent(row.issue_key)}?fields=status`,
      })
      const remote = (cur.json as { fields?: { status?: { name?: string } } } | null)?.fields?.status?.name ?? ''
      if (remote && remote.toLowerCase() !== want.toLowerCase()) {
        const tr = await transport({
          method: 'GET',
          path: `/rest/api/2/issue/${encodeURIComponent(row.issue_key)}/transitions`,
        })
        const list = (tr.json as { transitions?: Array<{ id: string; to?: { name?: string } }> } | null)?.transitions ?? []
        const hit = list.find((t) => (t.to?.name ?? '').toLowerCase() === want.toLowerCase())
        if (!hit) {
          statusOk = false
          errors.push({ rowId, error: `${row.issue_key} has no transition to ${want} (it is ${remote})` })
        } else {
          const moved = await transport({
            method: 'POST',
            path: `/rest/api/2/issue/${encodeURIComponent(row.issue_key)}/transitions`,
            body: { transition: { id: hit.id } },
          })
          if (moved.status < 200 || moved.status >= 300) {
            statusOk = false
            errors.push({ rowId, error: `Jira transition ${row.issue_key} → ${moved.status}` })
          }
        }
      }
    }
    let commentsOk = true
    const pendingComments = all<{ id: number; body: string }>(
      "SELECT id, body FROM comment WHERE row_id=? AND post_state='pending' ORDER BY id", rowId,
    )
    for (const c of pendingComments) {
      const posted = await transport({
        method: 'POST',
        path: `/rest/api/2/issue/${encodeURIComponent(row.issue_key)}/comment`,
        body: { body: c.body },
      })
      if (posted.status >= 200 && posted.status < 300) await notifyIssue(transport, row.issue_key, c.body)
      if (posted.status < 200 || posted.status >= 300) {
        commentsOk = false
        errors.push({ rowId, error: `Jira comment ${row.issue_key} → ${posted.status}` })
        break
      }
      const cid = (posted.json as { id?: string } | null)?.id ?? null
      run("UPDATE comment SET post_state='synced', jira_comment_id=? WHERE id=?", cid, c.id)
    }
    const rawLinks = cellRaw(rowId, 'links')
    let links: Array<{ type?: string; url?: string; title?: string }> = []
    if (rawLinks) { try { links = JSON.parse(rawLinks) } catch { links = [] } }
    for (const l of links) {
      if (!l.url) continue
      const delivered = linkDelivery(MAPPING, row.level, { type: l.type, url: l.url, title: l.title })
      if (!delivered || delivered.kind === 'skip') continue
      let body = delivered.kind === 'comment' ? delivered.body : delivered.comment
      if (delivered.kind === 'field') {
        const fieldPut = await transport({
          method: 'PUT',
          path: issueWritePath(row.issue_key),
          body: { fields: { [delivered.id]: delivered.value } },
        })
        if (fieldPut.status >= 200 && fieldPut.status < 300) continue
      }
      if (!body || commentHas(rowId, body)) continue
      const posted = await transport({
        method: 'POST',
        path: `/rest/api/2/issue/${encodeURIComponent(row.issue_key)}/comment`,
        body: { body },
      })
      if (posted.status >= 200 && posted.status < 300) await notifyIssue(transport, row.issue_key, body)
      if (posted.status < 200 || posted.status >= 300) {
        commentsOk = false
        errors.push({ rowId, error: `Jira comment ${row.issue_key} → ${posted.status}` })
        break
      }
      const cid = (posted.json as { id?: string } | null)?.id ?? null
      run(
        `INSERT INTO comment (row_id, jira_comment_id, author_name, author_display, body, jira_created_at, post_state, created_at)
         VALUES (?,?,?,?,?,?,'synced',?)`,
        rowId, cid, 'chia', 'Chia', body, now(), now(),
      )
    }
    let asideOk = true
    if (aside) {
      const posted = await transport({
        method: 'POST',
        path: `/rest/api/2/issue/${encodeURIComponent(row.issue_key)}/comment`,
        body: { body: aside },
      })
      if (posted.status >= 200 && posted.status < 300) await notifyIssue(transport, row.issue_key, aside)
      if (posted.status < 200 || posted.status >= 300) {
        asideOk = false
        errors.push({ rowId, error: `Jira comment ${row.issue_key} → ${posted.status}` })
      } else {
        const id = (posted.json as { id?: string } | null)?.id ?? null
        run(
          `INSERT INTO comment (row_id, jira_comment_id, author_name, author_display, body, jira_created_at, post_state, created_at)
           VALUES (?,?,?,?,?,?,'synced',?)`,
          rowId, id, 'chia', 'Chia', aside, now(), now(),
        )
      }
    }
    const rowError = errors.find((e) => e.rowId === rowId)?.error ?? null
    tx(() => {
      if (asideOk) run('UPDATE cell SET dirty=0, remote_value=value WHERE row_id=?', rowId)
      else run(`UPDATE cell SET dirty=0, remote_value=value WHERE row_id=? AND field_id NOT IN (
        SELECT id FROM field_def WHERE key IN ('co_owner','links','reviewer'))`, rowId)
      if (fields.duedate === null) run(`UPDATE row SET constraint_kind='asap' WHERE id=?`, rowId)
      if (putOk && statusOk && asideOk && commentsOk) {
        run(`UPDATE row SET sync_state='synced', sync_error=NULL, remote_updated_at=?, updated_at=? WHERE id=?`, now(), now(), rowId)
      } else {
        run(`UPDATE row SET sync_state='local', sync_error=?, updated_at=? WHERE id=?`, rowError, now(), rowId)
      }
    })
    if (putOk && statusOk && asideOk && commentsOk) pushed++
    } catch (e) {
      errors.push({ rowId, error: (e as Error).message })
      run(`UPDATE row SET sync_state='local', sync_error=?, updated_at=? WHERE id=?`, (e as Error).message.slice(0, 300), now(), rowId)
    }
  }
  return { pushed, failed: errors.length, errors }
}

const pushWait = new Map<number, ReturnType<typeof setTimeout>>()
const pushBusy = new Set<number>()
const pushAgain = new Set<number>()

function demoOn(): boolean {
  return get<{ value: string | null }>("SELECT value FROM app_setting WHERE key='demo_mode'")?.value === '1'
}

type StoredComment = { id: number; jira_comment_id: string | null; issue_key: string | null; body: string }

/** Remove comments in Jira, then locally. A comment with no Jira id is local only. */
export async function deleteJiraComments(rows: StoredComment[]): Promise<{ removed: number; failed: number }> {
  let removed = 0
  let failed = 0
  const live = !demoOn() && jiraReady()
  const transport = live ? jiraTransport() : null
  for (const c of rows) {
    if (transport && c.jira_comment_id && c.issue_key) {
      const res = await transport({
        method: 'DELETE',
        path: `/rest/api/2/issue/${encodeURIComponent(c.issue_key)}/comment/${encodeURIComponent(c.jira_comment_id)}`,
      })
      if (res.status !== 204 && (res.status < 200 || res.status >= 300)) {
        failed++
        run(`UPDATE row SET sync_state='local', sync_error=?, updated_at=? WHERE issue_key=?`,
          `DELETE comment ${c.jira_comment_id} → ${res.status}`, now(), c.issue_key)
        continue
      }
    }
    run('DELETE FROM comment WHERE id=?', c.id)
    removed++
  }
  return { removed, failed }
}

export async function deleteStoredComments(whereSql: string, args: unknown[] = []): Promise<{ removed: number; failed: number }> {
  const rows = all<StoredComment>(
    `SELECT c.id, c.jira_comment_id, c.body, r.issue_key
       FROM comment c JOIN row r ON r.id = c.row_id
      WHERE ${whereSql}`,
    ...args,
  )
  return deleteJiraComments(rows)
}

/** Drop the Jira comment that the mapping posted for this one link. */
export async function deleteLinkComments(
  rowId: number,
  link: { type?: string; url?: string; title?: string },
): Promise<{ removed: number; failed: number }> {
  if (!link.url) return { removed: 0, failed: 0 }
  const row = get<{ level: string; issue_key: string | null }>(
    'SELECT level, issue_key FROM row WHERE id=?', rowId,
  )
  if (!row) return { removed: 0, failed: 0 }
  const type = link.type || 'other'
  const mapped = renderComment(MAPPING, row.level, 'links', {
    url: link.url, title: link.title || link.url, type,
  }, type)
  const line = `${type}: ${link.url}`
  const comments = all<StoredComment>(
    `SELECT c.id, c.jira_comment_id, c.body, r.issue_key
       FROM comment c JOIN row r ON r.id = c.row_id
      WHERE c.row_id=?`,
    rowId,
  ).filter((c) => {
    if (mapped && (c.body === mapped || c.body.includes(mapped))) return true
    if (c.body.includes(`Design doc / PRD: ${link.url}`)) return true
    return c.body === line || c.body.startsWith(line) || c.body.includes(`\n${line}`)
  })
  return deleteJiraComments(comments)
}

/** Send one row to Jira as soon as it is edited, instead of waiting for the sync cycle. */
export function pushRowSoon(rowId: number) {
  if (demoOn() || !jiraReady()) return
  const prev = pushWait.get(rowId)
  if (prev) clearTimeout(prev)
  pushWait.set(rowId, setTimeout(() => {
    pushWait.delete(rowId)
    void runPush(rowId)
  }, 300))
}

async function runPush(rowId: number) {
  if (pushBusy.has(rowId)) { pushAgain.add(rowId); return }
  pushBusy.add(rowId)
  try {
    do {
      pushAgain.delete(rowId)
      await pushFields([rowId])
    } while (pushAgain.has(rowId))
  } catch (e) {
    log.warn('jira push failed', { rowId, err: e instanceof Error ? e.message : String(e) })
  } finally {
    pushBusy.delete(rowId)
    if (pushAgain.has(rowId)) {
      pushAgain.delete(rowId)
      void runPush(rowId)
    }
  }
}

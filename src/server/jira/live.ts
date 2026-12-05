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
import type { JiraOp } from './compile.ts'

export function jiraReady(): boolean {
  const s = status()
  return s.configured && s.verifiedAt != null
}

function authHeader(): string {
  const c = credsFromDb()
  if (c.authKind === 'basic') {
    return 'Basic ' + Buffer.from(`${c.basicUsername ?? ''}:${c.token}`).toString('base64')
  }
  return `Bearer ${c.token}`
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
      path: `/rest/api/2/issue/${encodeURIComponent(row.issue_key)}?fields=summary,description,labels,status,updated,comment`,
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
        run('UPDATE row SET stage=?, status_name=?, status_category=?, updated_at=? WHERE id=?',
          merged.stage, merged.stage.replace(/_/g, ' '), cat, now(), rowId)
      }
      if (merged.labels) {
        for (const name of merged.labels) {
          run('INSERT INTO row_label (row_id, name) VALUES (?,?) ON CONFLICT(row_id, name) DO NOTHING', rowId, name)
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
  return { pulled, skipped, errors }
}

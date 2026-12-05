/** Read + mutate APIs for the sheet, commit board, Kanban and Gantt (SPEC §11). */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { FastifyInstance } from 'fastify'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, writeFileSync } from 'node:fs'
import { all, get, run, tx, now } from '../db/index.ts'
import { recompute, previewShift, loadCalendar, workingDaysInclusive, hoursPerDaySetting, parse as parseIso, rowEta } from '../schedule.ts'
import { isDemo } from './demo.ts'
import { compileRow, type JiraOp, type SkipReport } from '../jira/compile.ts'
import { applyOps, jiraReady, pullIssues, pushRowSoon } from '../jira/live.ts'
import { requiredFor } from './mutate.ts'
import { status } from '../jira/credential.ts'
import { ensureWorkbook } from '../workbook.ts'
import { MAPPING, MAPPING_BY_LEVEL } from '../../../config/jira.mapping.ts'

type RowRec = {
  id: number; sheet_id: number; level: string; parent_row_id: number | null
  position: number; serial: number | null; summary: string; description: string | null
  issue_key: string | null; stage: string | null; status_name: string | null
  blocked: number; duration: number | null; duration_unit: string
  schedule_mode: string; constraint_kind: string; constraint_date: string | null
  computed_start: string | null; computed_end: string | null
  total_slack: number | null; on_critical_path: number; schedule_error: string | null
  committed: number | null; spawn_template_id: string | null; bar_color: string | null
  sync_state: string; sync_error: string | null; pinned: number
}

const STAGES = ['to_start', 'in_progress', 'done', 'testing_pending', 'testing_done', 'automation_done'] as const
type Stage = (typeof STAGES)[number]
/** Stages where work is finished, so a past end date is history, not a problem. */
const FINISHED: readonly string[] = ['done', 'testing_done', 'automation_done']

const today = () => new Date().toISOString().slice(0, 10)
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000)

/**
 * Batch hydration context (§18.4 performance contract).
 *
 * hydrate() needs ~a dozen lookups per row; issued per-row that is thousands
 * of queries per board request and was measured at ~100 req/s under load.
 * Request handlers wrap their hydration in withHydrateCtx(), which prefetches
 * the whole workbook's rows/cells/labels/deps/comments in EIGHT set-based
 * queries; hydrate() then reads from maps. With no context active, hydrate()
 * falls back to the per-row queries — behavior is identical either way, and
 * the test suite pins that.
 */
type CellRec = { row_id: number; key: string; kind: string; value: string | null; dirty: number }
type HCtx = {
  wbId: number
  rowById: Map<number, RowRec>
  cellsByRow: Map<number, CellRec[]>
  labelsByRow: Map<number, string[]>
  depsByRow: Map<number, Array<{ id: number; pred_row_id: number; dep_type: string; lag: number; cross_sheet: number }>>
  commentAgg: Map<number, { n: number; t: number | null }>
  lastCommentByRow: Map<number, { author_display: string | null; author_name: string | null; body: string; at: number | null; post_state: string }>
  spawnedByRow: Map<number, Array<{ created_issue_key: string | null; template_id: string }>>
  sheetById: Map<number, { workbook_id: number; comments_cleared_at: number | null; short_code: string | null }>
  inheritKeys: string[]
}
const hydrateStore = new AsyncLocalStorage<HCtx>()
function hc(): HCtx | undefined {
  return hydrateStore.getStore()
}
function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

function buildHydrateCtx(wbId: number): HCtx {
  const rowById = new Map<number, RowRec>()
  // every row, deleted included — parent walks must never dead-end
  for (const r of all<RowRec>(
    'SELECT r.* FROM row r JOIN sheet s ON s.id=r.sheet_id WHERE s.workbook_id=?', wbId,
  )) rowById.set(r.id, r)

  const cellsByRow = new Map<number, CellRec[]>()
  for (const c of all<CellRec>(
    `SELECT c.row_id, f.key, f.kind, c.value, c.dirty
       FROM cell c JOIN field_def f ON f.id=c.field_id WHERE f.workbook_id=?`, wbId,
  )) { (cellsByRow.get(c.row_id) ?? cellsByRow.set(c.row_id, []).get(c.row_id)!).push(c) }

  const labelsByRow = new Map<number, string[]>()
  for (const l of all<{ row_id: number; name: string }>(
    `SELECT rl.row_id, rl.name FROM row_label rl
       JOIN row r ON r.id=rl.row_id JOIN sheet s ON s.id=r.sheet_id
      WHERE s.workbook_id=? ORDER BY rl.name`, wbId,
  )) { (labelsByRow.get(l.row_id) ?? labelsByRow.set(l.row_id, []).get(l.row_id)!).push(l.name) }

  const depsByRow = new Map<number, Array<{ id: number; pred_row_id: number; dep_type: string; lag: number; cross_sheet: number }>>()
  for (const d of all<{ succ_row_id: number; id: number; pred_row_id: number; dep_type: string; lag: number; cross_sheet: number }>(
    `SELECT d.succ_row_id, d.id, d.pred_row_id, d.dep_type, d.lag, d.cross_sheet
       FROM row_dependency d JOIN row r ON r.id=d.succ_row_id JOIN sheet s ON s.id=r.sheet_id
      WHERE s.workbook_id=?`, wbId,
  )) { (depsByRow.get(d.succ_row_id) ?? depsByRow.set(d.succ_row_id, []).get(d.succ_row_id)!).push(d) }

  const commentAgg = new Map<number, { n: number; t: number | null }>()
  for (const c of all<{ row_id: number; n: number; t: number | null }>(
    'SELECT row_id, COUNT(*) n, MAX(COALESCE(jira_created_at, created_at)) t FROM comment GROUP BY row_id',
  )) commentAgg.set(c.row_id, { n: c.n, t: c.t })

  const lastCommentByRow = new Map<number, { author_display: string | null; author_name: string | null; body: string; at: number | null; post_state: string }>()
  for (const c of all<{ row_id: number; author_display: string | null; author_name: string | null; body: string; at: number | null; post_state: string }>(
    `SELECT row_id, author_display, author_name, body,
            COALESCE(jira_created_at, created_at) at, post_state
       FROM comment ORDER BY row_id, COALESCE(jira_created_at, created_at) DESC`,
  )) { if (!lastCommentByRow.has(c.row_id)) lastCommentByRow.set(c.row_id, c) }

  const spawnedByRow = new Map<number, Array<{ created_issue_key: string | null; template_id: string }>>()
  for (const sp of all<{ source_row_id: number; created_issue_key: string | null; template_id: string }>(
    "SELECT source_row_id, created_issue_key, template_id FROM spawn_record WHERE status='done'",
  )) { (spawnedByRow.get(sp.source_row_id) ?? spawnedByRow.set(sp.source_row_id, []).get(sp.source_row_id)!).push(sp) }

  const sheetById = new Map<number, { workbook_id: number; comments_cleared_at: number | null; short_code: string | null }>()
  for (const sh of all<{ id: number; workbook_id: number; comments_cleared_at: number | null; short_code: string | null }>(
    'SELECT id, workbook_id, comments_cleared_at, short_code FROM sheet WHERE workbook_id=?', wbId,
  )) sheetById.set(sh.id, sh)

  return {
    wbId, rowById, cellsByRow, labelsByRow, depsByRow, commentAgg,
    lastCommentByRow, spawnedByRow, sheetById, inheritKeys: inheritableKeys(wbId),
  }
}

/** Reentrant: nested wraps reuse the outer context (export loops over sheetRows). */
function withHydrateCtx<T>(wbId: number, fn: () => T): T {
  // Each request keeps its own copy. Two people opening the board at once
  // must not share, or clear, the other's row map.
  if (hc()) return fn()
  return hydrateStore.run(buildHydrateCtx(wbId), fn)
}

/** The FEAT a row belongs to — shown as a breadcrumb on board cards. */
function rowLookup(id: number): RowRec | undefined {
  return hc() ? hc()!.rowById.get(id) : get<RowRec>('SELECT * FROM row WHERE id=?', id)
}
function featOfRow(r: RowRec): { id: number; key: string | null; name: string; color: string | null } | null {
  let cur: RowRec | undefined = r
  let guard = 0
  while (cur && guard++ < 10) {
    if (cur.level === 'feat') {
      return { id: cur.id, key: cur.issue_key, name: cur.summary, color: cur.bar_color }
    }
    if (!cur.parent_row_id) return null
    cur = rowLookup(cur.parent_row_id)
  }
  return null
}

/** Field keys whose config opts into inheritance (Component, Sub-component, …). */
function inheritableKeys(workbookId: number): string[] {
  return all<{ key: string; config: string }>(
    'SELECT key, config FROM field_def WHERE workbook_id=?', workbookId,
  ).filter((f) => {
    try { return !!(JSON.parse(f.config || '{}') as { inherit?: boolean }).inherit } catch { return false }
  }).map((f) => f.key)
}

/** The nearest ancestor that has an explicit value for this field. */
function inheritedValue(rowId: number, key: string): { value: unknown; fromId: number; fromSummary: string; fromLevel: string } | null {
  if (hc()) {
    let cur = hc()!.rowById.get(rowId)
    let guard = 0
    while (cur?.parent_row_id && guard++ < 10) {
      const p = hc()!.rowById.get(cur.parent_row_id)
      if (!p) return null
      const hit = (hc()!.cellsByRow.get(p.id) ?? []).find((c) => c.key === key && c.value != null)
      if (hit?.value) return { value: parseJson(hit.value), fromId: p.id, fromSummary: p.summary, fromLevel: p.level }
      cur = p
    }
    return null
  }
  let cur = get<{ parent_row_id: number | null }>('SELECT parent_row_id FROM row WHERE id=?', rowId)
  let guard = 0
  while (cur?.parent_row_id && guard++ < 10) {
    const pid: number = cur.parent_row_id
    const hit = get<{ value: string | null }>(
      `SELECT c.value FROM cell c JOIN field_def f ON f.id=c.field_id
        WHERE c.row_id=? AND f.key=? AND c.value IS NOT NULL`, pid, key,
    )
    if (hit?.value) {
      const p = get<{ summary: string; level: string }>('SELECT summary, level FROM row WHERE id=?', pid)
      return { value: parseJson(hit.value), fromId: pid, fromSummary: p?.summary ?? '', fromLevel: p?.level ?? '' }
    }
    cur = get<{ parent_row_id: number | null }>('SELECT parent_row_id FROM row WHERE id=?', pid)
  }
  return null
}

function hydrate(r: RowRec) {
  const cells = hc()
    ? (hc()!.cellsByRow.get(r.id) ?? [])
    : all<{ key: string; kind: string; value: string | null; dirty: number }>(
        `SELECT f.key, f.kind, c.value, c.dirty FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=?`,
        r.id,
      )
  const values: Record<string, unknown> = {}
  const dirtyFields: string[] = []
  for (const c of cells) {
    values[c.key] = parseJson(c.value)
    if (c.dirty) dirtyFields.push(c.key)
  }
  // Fill blanks from the nearest ancestor, flagged so the UI can show it as
  // inherited rather than passing it off as the row's own value.
  const inhKeys = hc() ? hc()!.inheritKeys : inheritableKeys(
    get<{ workbook_id: number }>('SELECT workbook_id FROM sheet WHERE id=?', r.sheet_id)?.workbook_id ?? 0,
  )
  const inheritedFrom: Record<string, { from: string; level: string }> = {}
  for (const key of inhKeys) {
    if (values[key] != null) continue
    const inh = inheritedValue(r.id, key)
    if (inh) {
      values[key] = inh.value
      inheritedFrom[key] = { from: inh.fromSummary, level: inh.fromLevel }
    }
  }
  const rawDeps = hc()
    ? (hc()!.depsByRow.get(r.id) ?? [])
    : all<{ id: number; pred_row_id: number; dep_type: string; lag: number; cross_sheet: number }>(
        'SELECT id, pred_row_id, dep_type, lag, cross_sheet FROM row_dependency WHERE succ_row_id=?', r.id,
      )
  const rawPreds = rawDeps.map((d) => {
    const p = hc()
      ? hc()!.rowById.get(d.pred_row_id)
      : get<{ serial: number | null; issue_key: string | null; summary: string; sheet_id: number; computed_start: string | null; computed_end: string | null; constraint_kind: string; constraint_date: string | null }>(
          'SELECT serial, issue_key, summary, sheet_id, computed_start, computed_end, constraint_kind, constraint_date FROM row WHERE id=?', d.pred_row_id,
        )
    const code = hc()
      ? hc()!.sheetById.get((p as RowRec | undefined)?.sheet_id ?? 0)?.short_code
      : get<{ short_code: string | null }>('SELECT short_code FROM sheet WHERE id=?', p?.sheet_id ?? 0)?.short_code
    // Which date this predecessor alone would impose. The engine takes the MAX
    // across all of them, so the one matching that max is the binding
    // constraint — the answer to "why does this start here?".
    const predFinish = p ? rowEta(p) : null
    const implied = d.dep_type === 'SS' ? p?.computed_start ?? null : predFinish
    return {
      id: d.id, rowId: d.pred_row_id, type: d.dep_type, lag: d.lag, crossSheet: !!d.cross_sheet,
      serial: p?.serial ?? null, issueKey: p?.issue_key ?? null, summary: p?.summary ?? '',
      predStart: p?.computed_start ?? null, predEnd: predFinish,
      implied,
      // §5.7: local serial, or SHEETCODE!serial when the target is in another sheet
      token: d.cross_sheet ? `${code ?? '?'}!${p?.serial ?? '?'}` : String(p?.serial ?? '?'),
      driving: false,
    }
  })
  // Tag the latest-implying predecessor(s). Ties are all marked: with equal
  // constraints there genuinely is no single driver.
  const latest = rawPreds.reduce<string | null>(
    (acc, p) => (p.implied && (!acc || p.implied > acc) ? p.implied : acc), null,
  )
  if (latest) for (const p of rawPreds) if (p.implied === latest) p.driving = true
  const preds = rawPreds
  return {
    id: r.id, sheetId: r.sheet_id, level: r.level, parentId: r.parent_row_id,
    serial: r.serial, summary: r.summary, description: r.description,
    issueKey: r.issue_key, stage: r.stage, statusName: r.status_name, blocked: !!r.blocked,
    duration: r.duration, durationUnit: r.duration_unit, scheduleMode: r.schedule_mode,
    constraintKind: r.constraint_kind, constraintDate: r.constraint_date,
    start: r.computed_start, end: r.computed_end,
    eta: rowEta(r),
    etaPinned: r.schedule_mode === 'manual' && r.constraint_kind === 'fixed' && !!r.constraint_date,
    slack: r.total_slack, critical: !!r.on_critical_path, scheduleError: r.schedule_error,
    committed: r.committed, spawnTemplate: r.spawn_template_id, barColor: r.bar_color,
    pinned: !!r.pinned,
    ...(() => {
      // Late means past the ETA, not the schedule end. Unfinished is the
      // operative part — a completed task with an old ETA is simply done.
      const t = today()
      const etaDay = rowEta(r)
      const late = !!etaDay && etaDay < t && !FINISHED.includes(r.stage ?? '')
      const dueSoon = !late && !!etaDay && !FINISHED.includes(r.stage ?? '')
        && daysBetween(t, etaDay) >= 0 && daysBetween(t, etaDay) <= 2
      return {
        overdue: late,
        overdueDays: late && etaDay ? daysBetween(etaDay, t) : 0,
        dueSoon,
        dueInDays: dueSoon && etaDay ? daysBetween(t, etaDay) : null,
      }
    })(),
    syncState: r.sync_state, syncError: r.sync_error, dirty: dirtyFields.length, dirtyFields,
    feat: r.level === 'feat' ? null : featOfRow(r),
    labels: hc()
      ? (hc()!.labelsByRow.get(r.id) ?? [])
      : all<{ name: string }>('SELECT name FROM row_label WHERE row_id=? ORDER BY name', r.id).map((x) => x.name),
    comments: hc()
      ? (hc()!.commentAgg.get(r.id)?.n ?? 0)
      : get<{ n: number }>('SELECT COUNT(*) n FROM comment WHERE row_id=?', r.id)?.n ?? 0,
    ...(() => {
      const clearedAt = (hc()
        ? hc()!.sheetById.get(r.sheet_id)?.comments_cleared_at
        : get<{ comments_cleared_at: number | null }>(
            'SELECT comments_cleared_at FROM sheet WHERE id=?', r.sheet_id,
          )?.comments_cleared_at) ?? null
      const last = (hc()
        ? hc()!.commentAgg.get(r.id)?.t
        : get<{ t: number | null }>(
            'SELECT MAX(COALESCE(jira_created_at, created_at)) t FROM comment WHERE row_id=?', r.id,
          )?.t) ?? null
      const lastComment = hc()
        ? hc()!.lastCommentByRow.get(r.id) ?? null
        : get<{ author_display: string | null; author_name: string | null; body: string; at: number | null; post_state: string }>(
            `SELECT author_display, author_name, body, COALESCE(jira_created_at, created_at) at, post_state
               FROM comment WHERE row_id=? ORDER BY COALESCE(jira_created_at, created_at) DESC LIMIT 1`,
            r.id,
          )
      return {
        lastCommentAt: last,
        lastComment: lastComment
          ? {
              author: lastComment.author_display ?? lastComment.author_name ?? '—',
              // Trimmed for the hover card; the drawer has the full text.
              body: lastComment.body.length > 400 ? lastComment.body.slice(0, 400) + '…' : lastComment.body,
              at: lastComment.at,
              pending: lastComment.post_state === 'pending',
            }
          : null,
        // "Updated" means: commented since the status was last cleared. With no
        // clear ever recorded, any comment counts.
        commentedSinceClear: last != null && (clearedAt == null || last > clearedAt),
      }
    })(),
    spawned: hc()
      ? (hc()!.spawnedByRow.get(r.id) ?? [])
      : all<{ created_issue_key: string | null; template_id: string }>(
          "SELECT created_issue_key, template_id FROM spawn_record WHERE source_row_id=? AND status='done'", r.id,
        ),
    predecessors: preds,
    values,
    inheritedFrom,
  }
}

export const sheetRows = (sheetId: number) => {
  const wbId = get<{ workbook_id: number }>('SELECT workbook_id FROM sheet WHERE id=?', sheetId)?.workbook_id ?? 0
  return withHydrateCtx(wbId, () =>
    all<RowRec>('SELECT * FROM row WHERE sheet_id=? AND deleted_at IS NULL ORDER BY position', sheetId).map(hydrate))
}

/** The local diff as ordered Jira calls. Shared by GET /api/push/payloads and the live apply engine. */
export function gatherPushOps(filter: { rowId?: number | null; sheetId?: number | null } = {}): {
  ops: JiraOp[]
  skipped: SkipReport[]
  groups: Array<{ group: string; rowId: number; key: string | null; summary: string; calls: number }>
} {
  const wb = get<{ id: number; jira_project_key: string }>(
    'SELECT id, jira_project_key FROM workbook ORDER BY position, id LIMIT 1',
  )
  if (!wb) return { ops: [], skipped: [], groups: [] }
  const rowFilter = filter.rowId || null
  const sheetFilter = filter.sheetId || null
  const sheets = all<{ id: number; name: string; epic_issue_key: string | null }>(
    sheetFilter
      ? 'SELECT id,name,epic_issue_key FROM sheet WHERE id=?'
      : 'SELECT id,name,epic_issue_key FROM sheet WHERE archived_at IS NULL ORDER BY position',
    ...(sheetFilter ? [sheetFilter] : []),
  )
  const TYPE: Record<string, string> = {
    epic: '__TODO_ISSUETYPE_EPIC__', feat: '__TODO_ISSUETYPE_FEAT__',
    task: '__TODO_ISSUETYPE_TASK__', subtask: '__TODO_ISSUETYPE_SUBTASK__',
  }
  const ops: JiraOp[] = []
  const skipped: SkipReport[] = []
  withHydrateCtx(wb.id, () => {
    for (const sh of sheets) {
      for (const r of sheetRows(sh.id)) {
        if (rowFilter && r.id !== rowFilter) continue
        const pending = all<{ body: string }>(
          "SELECT body FROM comment WHERE row_id=? AND post_state='pending'", r.id,
        ).map((c) => c.body)
        const compiled = compileRow({
          projectKey: wb.jira_project_key,
          epicKey: sh.epic_issue_key,
          row: {
            id: r.id, level: r.level, issueKey: r.issueKey, summary: r.summary,
            description: r.description, stage: r.stage, start: r.start, end: r.end,
            labels: r.labels, dirty: r.dirty, dirtyFields: r.dirtyFields, values: r.values,
            predecessors: r.predecessors.map((p) => ({ issueKey: p.issueKey, serial: p.serial, type: p.type, lag: p.lag })),
          },
          pendingComments: pending,
          mapping: MAPPING,
          issueTypeIds: TYPE,
          epicNameField: '__TODO_CF_EPIC_NAME__',
          epicLinkField: '__TODO_CF_EPIC_LINK__',
        })
        ops.push(...compiled.ops)
        skipped.push(...compiled.skipped)
      }
    }
  })
  const groups: Array<{ group: string; rowId: number; key: string | null; summary: string; calls: number }> = []
  for (const o of ops) {
    const g = groups.find((x) => x.group === o.group)
    if (g) g.calls++
    else groups.push({ group: o.group, rowId: o.rowId, key: o.key, summary: o.summary, calls: 1 })
  }
  return { ops, skipped, groups }
}

export function registerData(app: FastifyInstance) {
  /** Everything the shell needs in one call. */
  app.get('/api/app/bootstrap', async () => {
    let wb = get<{ id: number; name: string; jira_project_key: string; pipeline: string; commit_config: string }>(
      'SELECT id,name,jira_project_key,pipeline,commit_config FROM workbook ORDER BY position, id LIMIT 1',
    )
    if (!wb) {
      if (!status().configured || isDemo()) return { demo: isDemo(), workbook: null }
      ensureWorkbook()
      wb = get<{ id: number; name: string; jira_project_key: string; pipeline: string; commit_config: string }>(
        'SELECT id,name,jira_project_key,pipeline,commit_config FROM workbook ORDER BY position, id LIMIT 1',
      )!
    }
    const sheets = all<{ id: number; name: string; short_code: string | null; epic_issue_key: string | null; color: string | null; position: number; component_id: string | null; component_name: string | null }>(
      'SELECT id,name,short_code,epic_issue_key,color,position,component_id,component_name FROM sheet WHERE workbook_id=? AND archived_at IS NULL ORDER BY position',
      wb.id,
    ).map((s) => {
      // COALESCE because SUM() over zero rows is NULL, which rendered as "null/0".
      const tally = get<{ total: number; done: number; dirty: number; committed: number }>(
        `SELECT COUNT(*) total,
                COALESCE(SUM(CASE WHEN stage IN ('done','testing_done','automation_done') THEN 1 ELSE 0 END), 0) done,
                0 dirty,
                COALESCE(SUM(CASE WHEN committed=1 THEN 1 ELSE 0 END), 0) committed
           FROM row WHERE sheet_id=? AND deleted_at IS NULL AND level NOT IN ('feat','epic')`, s.id,
      )
      const dirty = get<{ n: number }>(
        `SELECT COUNT(DISTINCT r.id) n FROM row r
           LEFT JOIN cell c ON c.row_id = r.id AND c.dirty = 1
          WHERE r.sheet_id=? AND r.deleted_at IS NULL
            AND (c.row_id IS NOT NULL OR r.sync_state = 'local'
              OR EXISTS (SELECT 1 FROM comment cm WHERE cm.row_id = r.id AND cm.post_state = 'pending'))`,
        s.id,
      )?.n ?? 0
      const epic = get<{ stage: string | null }>(
        "SELECT stage FROM row WHERE sheet_id=? AND level='epic' LIMIT 1", s.id,
      )
      const cleared = get<{ comments_cleared_at: number | null }>(
        'SELECT comments_cleared_at FROM sheet WHERE id=?', s.id,
      )?.comments_cleared_at ?? null
      const updated = get<{ n: number }>(
        `SELECT COUNT(DISTINCT c.row_id) n
           FROM comment c JOIN row r ON r.id = c.row_id
          WHERE r.sheet_id = ? AND r.deleted_at IS NULL AND r.level NOT IN ('feat','epic')
            AND COALESCE(c.jira_created_at, c.created_at) > ?`,
        s.id, cleared ?? 0,
      )?.n ?? 0
      const overdue = get<{ n: number }>(
        `SELECT COUNT(*) n FROM row
          WHERE sheet_id=? AND deleted_at IS NULL AND level NOT IN ('feat','epic')
            AND computed_end IS NOT NULL AND computed_end < ?
            AND COALESCE(stage,'') NOT IN ('done','testing_done','automation_done')`,
        s.id, today(),
      )?.n ?? 0
      return { ...s, ...tally, dirty, stage: epic?.stage ?? null, commentsClearedAt: cleared, updated, overdue }
    })
    return {
      demo: isDemo(),
      jiraBaseUrl: status().baseUrl,
      workbook: { id: wb.id, name: wb.name, projectKey: wb.jira_project_key, pipeline: parseJson(wb.pipeline) ?? [] },
      sheets,
      stages: STAGES,
      // The UI builds its "+ Add …" menus from this, so the rules live in one place.
      allowedChildren: { epic: ['feat'], feat: ['task', 'subtask'], task: ['subtask'], subtask: [] },
      requiredFields: Object.fromEntries(['epic', 'feat', 'task', 'subtask'].map((l) => [l, requiredFor(l)])),
      hoursPerDay: hoursPerDaySetting(),
      people: all('SELECT username, display_name, color_idx FROM app_user ORDER BY color_idx'),
      kpis: all('SELECT id, key, label, color FROM kpi_option WHERE active=1 ORDER BY position'),
      labels: all('SELECT id, name, color, is_system FROM label_catalog WHERE active=1 ORDER BY position'),
      fields: all('SELECT key,label,kind,levels,width,hidden,position FROM field_def WHERE workbook_id=? ORDER BY position', wb.id),
    }
  })

  app.get<{ Params: { id: string } }>('/api/sheets/:id/rows', async (req) => ({
    rows: sheetRows(Number(req.params.id)),
  }))

  /** Tri-state commit: true | false | null (blank) — §7.5. */
  app.post<{ Params: { id: string }; Body: { committed: boolean | null; reason?: string } }>(
    '/api/rows/:id/commit',
    async (req, reply) => {
      const id = Number(req.params.id)
      const r = get<{ id: number; stage: string | null }>('SELECT id,stage FROM row WHERE id=?', id)
      if (!r) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
      const v = req.body?.committed
      const stored = v === true ? 1 : v === false ? 0 : null
      const op = v === true ? 'commit' : v === false ? 'defer' : 'clear'
      tx(() => {
        run(
          'UPDATE row SET committed=?, committed_at=?, updated_at=? WHERE id=?',
          stored, stored === 1 ? now() : null, now(), id,
        )
        run(
          'INSERT INTO commit_log (row_id,op,stage_at,reason,at) VALUES (?,?,?,?,?)',
          id, op, r.stage, req.body?.reason ?? null, now(),
        )
        // mode 'label' → the committed label mirrors the flag (§7.5)
        if (stored === 1) run('INSERT INTO row_label (row_id,name) VALUES (?,?) ON CONFLICT DO NOTHING', id, 'committed')
        else run("DELETE FROM row_label WHERE row_id=? AND name='committed'", id)
        run("UPDATE row SET sync_state=CASE WHEN issue_key IS NULL THEN sync_state ELSE 'local' END, updated_at=? WHERE id=?", now(), id)
      })
      pushRowSoon(id)
      return { ok: true, committed: stored, op }
    },
  )

  /** Stage change. Gate-checked for `done` (§7.4); spawn preview returned (§7.6). */
  app.post<{ Params: { id: string }; Body: { stage: Stage; override?: boolean; statusName?: string } }>(
    '/api/rows/:id/stage',
    async (req, reply) => {
      const id = Number(req.params.id)
      const stage = req.body?.stage
      if (!STAGES.includes(stage)) {
        return reply.code(400).send({ error: { code: 'bad_stage', message: `stage must be one of ${STAGES.join(', ')}` } })
      }
      const statusName = (req.body?.statusName ?? '').trim().slice(0, 80)
      const r = get<RowRec>('SELECT * FROM row WHERE id=? AND deleted_at IS NULL', id)
      if (!r) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })

      if (stage === 'done' && !req.body?.override) {
        const gate = closeGate(id)
        if (!gate.pass) {
          return reply.code(409).send({
            error: { code: 'close_gate', message: 'Close gate not satisfied', rules: gate.rules },
          })
        }
      }

      const cat = stage === 'to_start' ? 'new'
        : ['done', 'testing_done', 'automation_done'].includes(stage) ? 'done' : 'indeterminate'
      run(
        "UPDATE row SET stage=?, status_name=?, status_category=?, sync_state=CASE WHEN issue_key IS NULL THEN sync_state ELSE 'local' END, updated_at=? WHERE id=?",
        stage, statusName || stage.replace(/_/g, ' '), cat, now(), id,
      )

      let spawn: { templates: Array<{ id: string; summary: string; owner: string | null }> } | null = null
      if (stage === 'done' && r.level !== 'feat') {
        // 'skipped' counts: a deliberate "no follow-ups" must silence the
        // offer, or spawn-skip would be decorative (found by tests/api2).
        const already = all<{ template_id: string }>(
          "SELECT template_id FROM spawn_record WHERE source_row_id=? AND status IN ('done','inflight','skipped')", id,
        ).map((x) => x.template_id)
        const pending = (['testing', 'automation'] as const).filter((t) => !already.includes(t))
        if (pending.length && !r.spawn_template_id) {
          const reviewer = get<{ value: string | null }>(
            `SELECT c.value FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=? AND f.key='reviewer'`, id,
          )
          const owner = reviewer?.value ? (parseJson(reviewer.value) as { displayName?: string } | null)?.displayName ?? null : null
          spawn = {
            templates: pending.map((t) => ({
              id: t,
              summary: `[${t === 'testing' ? 'Testing' : 'Automation'}] ${r.summary}`,
              owner,
            })),
          }
        }
      }
      pushRowSoon(id)
      return { ok: true, stage, spawn }
    },
  )

  /** §7.4 close gate: at least one Gerrit or design link. */
  function closeGate(rowId: number) {
    const links = get<{ value: string | null }>(
      `SELECT c.value FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=? AND f.key='links'`, rowId,
    )
    const rawLinks = links?.value ? parseJson(links.value) : []
    const parsed = Array.isArray(rawLinks) ? rawLinks as Array<{ type: string }> : []
    // Merged commits and PRs count as code evidence alongside Gerrit —
    // the git parser attaches them automatically on merge (§7.4).
    const hasCode = parsed.some((l) => ['gerrit', 'commit', 'pr'].includes(l.type))
    const hasDesign = parsed.some((l) => l.type === 'design')
    const rules = [
      { id: 'code', label: 'Code change (Gerrit / commit / PR)', ok: hasCode },
      { id: 'design', label: 'Design doc', ok: hasDesign },
    ]
    // require_any — one of them is enough
    return { pass: rules.some((r) => r.ok), rules }
  }

  app.get<{ Params: { id: string } }>('/api/rows/:id/close-gate', async (req) => closeGate(Number(req.params.id)))

  /**
   * Resolve a Jira issue key (PROJ-460), sheet short code (UA) or sheet/epic
   * name to local ids — so API and MCP callers can speak Jira keys without
   * ever seeing a row id. Case-insensitive.
   */
  app.get<{ Querystring: { key?: string } }>('/api/resolve', async (req, reply) => {
    const key = (req.query.key ?? '').trim()
    if (!key) return reply.code(400).send({ error: { code: 'missing_key', message: 'Pass ?key=PROJ-460 (issue key), a sheet short code, or a sheet name' } })
    const row = get<{ id: number; sheet_id: number; level: string; summary: string; issue_key: string | null }>(
      'SELECT id, sheet_id, level, summary, issue_key FROM row WHERE issue_key=? COLLATE NOCASE AND deleted_at IS NULL', key,
    )
    if (row) {
      return { kind: 'row', rowId: row.id, sheetId: row.sheet_id, level: row.level, summary: row.summary, issueKey: row.issue_key }
    }
    const sheet = get<{ id: number; name: string; epic_issue_key: string | null }>(
      `SELECT id, name, epic_issue_key FROM sheet
        WHERE archived_at IS NULL AND (epic_issue_key=? COLLATE NOCASE OR short_code=? COLLATE NOCASE OR name=? COLLATE NOCASE)`,
      key, key, key,
    )
    if (sheet) {
      const epicRow = get<{ id: number }>("SELECT id FROM row WHERE sheet_id=? AND level='epic' AND deleted_at IS NULL", sheet.id)
      return { kind: 'sheet', sheetId: sheet.id, rowId: epicRow?.id ?? null, level: 'epic', summary: sheet.name, issueKey: sheet.epic_issue_key }
    }
    return reply.code(404).send({ error: { code: 'not_found', message: `Nothing matches "${key}" — not an issue key, sheet code or sheet name` } })
  })

  /** Scheduling edit: duration / dates / mode. Returns the blast radius (§7.8). */
  app.patch<{ Params: { id: string }; Body: { duration?: number | null; durationUnit?: string; start?: string; end?: string; eta?: string | null; mode?: 'auto' | 'manual'; preview?: boolean } }>(
    '/api/rows/:id/schedule',
    async (req, reply) => {
      const id = Number(req.params.id)
      const r = get<RowRec>('SELECT * FROM row WHERE id=?', id)
      if (!r) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
      const wb = get<{ workbook_id: number }>('SELECT workbook_id FROM sheet WHERE id=?', r.sheet_id)!

      if (req.body && 'eta' in req.body) {
        const eta = req.body.eta
        if (eta != null && !/^\d{4}-\d{2}-\d{2}$/.test(eta)) {
          return reply.code(400).send({ error: { code: 'bad_eta', message: 'ETA must be a YYYY-MM-DD date.' } })
        }
        tx(() => {
          if (eta) {
            run(
              `UPDATE row SET schedule_mode='manual', constraint_kind='fixed', constraint_date=?,
                 computed_end=?,
                 is_milestone=CASE WHEN computed_start IS NOT NULL AND computed_start != ? THEN 0 ELSE 1 END,
                 sync_state=CASE WHEN issue_key IS NULL THEN sync_state ELSE 'local' END, updated_at=?
               WHERE id=?`,
              eta, eta, eta, now(), id,
            )
          } else {
            run(
              `UPDATE row SET schedule_mode='auto', constraint_kind='fixed', constraint_date=NULL, is_milestone=0,
                 sync_state=CASE WHEN issue_key IS NULL THEN sync_state ELSE 'local' END, updated_at=?
               WHERE id=?`,
              now(), id,
            )
            if (r.duration == null) run('UPDATE row SET computed_start=NULL, computed_end=NULL WHERE id=?', id)
          }
        })
        const res = recompute(wb.workbook_id)
        pushRowSoon(id)
        const after = get<{ computed_end: string | null; constraint_date: string | null }>(
          'SELECT computed_end, constraint_date FROM row WHERE id=?', id,
        )
        return {
          ok: true, scheduled: res.updated, cycles: res.cycles, errors: res.errors,
          eta: after?.constraint_date ?? after?.computed_end ?? null,
        }
      }

      if (req.body?.preview && req.body.start && req.body.end) {
        return previewShift(wb.workbook_id, id, req.body.start, req.body.end)
      }
      // Any two of start / duration / end determine the third. An explicit end
      // is converted to the duration that reproduces it over working days, so
      // the schedule stays driven by one quantity rather than two that can drift.
      let derivedDuration: number | null = null
      if (req.body?.end) {
        const sheet = get<{ calendar_id: number | null }>('SELECT calendar_id FROM sheet WHERE id=?', r.sheet_id)
        const cal = loadCalendar(sheet?.calendar_id ?? null)
        const startIso = req.body?.start ?? r.computed_start
        if (!startIso) {
          return reply.code(400).send({
            error: { code: 'no_start', message: 'Set a start date before an end date — the duration is measured from it.' },
          })
        }
        if (req.body.end < startIso) {
          return reply.code(400).send({
            error: { code: 'end_before_start', message: `End (${req.body.end}) is before start (${startIso}).` },
          })
        }
        derivedDuration = workingDaysInclusive(parseIso(startIso), parseIso(req.body.end), cal,
          (r.duration_unit === 'ed' ? 'ed' : 'd'))
      }

      const unit = req.body?.durationUnit
      if (unit !== undefined && !['d', 'ed', 'h'].includes(unit)) {
        return reply.code(400).send({ error: { code: 'bad_unit', message: 'durationUnit must be d, ed or h' } })
      }

      tx(() => {
        const dur = derivedDuration ?? req.body?.duration
        if (dur !== undefined && dur !== null) run('UPDATE row SET duration=? WHERE id=?', dur, id)
        // Editing the END always lands in days (that is what the dates say);
        // an explicit unit rides along with a duration edit.
        if (derivedDuration != null) run("UPDATE row SET duration_unit='d' WHERE id=?", id)
        else if (unit && req.body?.duration != null) run('UPDATE row SET duration_unit=? WHERE id=?', unit, id)
        if (req.body?.mode) run('UPDATE row SET schedule_mode=? WHERE id=?', req.body.mode, id)
        if (req.body?.start) {
          // A pinned ETA lives in constraint_date. A start edit must not replace it.
          if (r.constraint_kind === 'fixed' && r.constraint_date) {
            run('UPDATE row SET computed_start=? WHERE id=?', req.body.start, id)
          } else {
            run(
              "UPDATE row SET computed_start=?, constraint_kind='snet', constraint_date=? WHERE id=?",
              req.body.start, req.body.start, id,
            )
          }
        }
      })
      const res = recompute(wb.workbook_id)
      const after = get<{ computed_start: string | null; computed_end: string | null; duration: number | null }>(
        'SELECT computed_start, computed_end, duration FROM row WHERE id=?', id,
      )
      return {
        ok: true, scheduled: res.updated, cycles: res.cycles, errors: res.errors,
        start: after?.computed_start ?? null, end: after?.computed_end ?? null, duration: after?.duration ?? null,
        derivedDuration,
      }
    },
  )

  app.post<{ Params: { id: string }; Body: { summary?: string; description?: string } }>(
    '/api/rows/:id/text',
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!get('SELECT 1 FROM row WHERE id=?', id)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
      }
      if (req.body?.summary !== undefined) {
        const s = req.body.summary.trim()
        if (!s) {
          return reply.code(400).send({
            error: { code: 'empty_summary', message: 'Jira rejects an empty summary, so it cannot be cleared.' },
          })
        }
        run("UPDATE row SET summary=?, sync_state=CASE WHEN issue_key IS NULL THEN sync_state ELSE 'local' END, updated_at=? WHERE id=?", s, now(), id)
      }
      if (req.body?.description !== undefined) {
        run("UPDATE row SET description=?, sync_state=CASE WHEN issue_key IS NULL THEN sync_state ELSE 'local' END, updated_at=? WHERE id=?", req.body.description, now(), id)
      }
      pushRowSoon(id)
      return { ok: true }
    },
  )

  /** Commit board — three columns (§8.3). */
  app.get<{ Querystring: { labels?: string; owners?: string; kpis?: string; sheetIds?: string; featIds?: string; commit?: string } }>(
    '/api/commit-board',
    async (req) => {
      const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
      if (!wb) return { columns: [] }
      const wantLabels = (req.query.labels ?? '').split(',').filter(Boolean)
      const wantOwners = (req.query.owners ?? '').split(',').filter(Boolean)
      const wantKpis = (req.query.kpis ?? '').split(',').filter(Boolean)
      const cbRaw = (req.query.sheetIds ?? '').split(',').map(Number)
      const cbNone = cbRaw.includes(-1)
      const wantSheets = cbRaw.filter((n) => n > 0)
      const fbRaw = (req.query.featIds ?? '').split(',').map(Number)
      const fbNone = fbRaw.includes(-1)
      const wantFeats = fbRaw.filter((n) => n > 0)
      const wantCommit = parseCommitFilter(req.query.commit)

      const rows = withHydrateCtx(wb.id, () => all<RowRec>(
        `SELECT r.* FROM row r JOIN sheet s ON s.id=r.sheet_id
          WHERE s.workbook_id=? AND r.deleted_at IS NULL AND r.level NOT IN ('feat','epic') ORDER BY s.position, r.position`,
        wb.id,
      ).map(hydrate))

      const match = (r: ReturnType<typeof hydrate>) => {
        if (cbNone || fbNone) return false
        if (wantSheets.length && !wantSheets.includes(r.sheetId)) return false
        if (wantFeats.length && !(r.feat && wantFeats.includes(r.feat.id))) return false
        if (wantCommit.length && !wantCommit.includes(commitBucket(r.committed))) return false
        if (wantLabels.length && !wantLabels.some((l) => r.labels.includes(l))) return false
        if (wantOwners.length) {
          const o = (r.values['owner'] as { name?: string } | null)?.name
          if (!o || !wantOwners.includes(o)) return false
        }
        if (wantKpis.length) {
          const k = (r.values['kpi_alignment'] as Array<{ id: string }> | null) ?? []
          if (!k.some((x) => wantKpis.includes(x.id))) return false
        }
        return true
      }
      const visible = rows.filter(match)
      const bucket = (c: number | null) => (c === 1 ? 'committed' : c === 0 ? 'deferred' : 'undecided')
      const sheetName = (id: number) =>
        get<{ name: string; epic_issue_key: string | null }>('SELECT name, epic_issue_key FROM sheet WHERE id=?', id)!

      const columns = (['undecided', 'deferred', 'committed'] as const).map((id) => ({
        id,
        label: id === 'undecided' ? 'Undecided' : id === 'deferred' ? 'Deferred' : 'Committed',
        count: visible.filter((r) => bucket(r.committed) === id).length,
        groups: [...new Set(visible.filter((r) => bucket(r.committed) === id).map((r) => r.sheetId))].map((sid) => ({
          sheetId: sid,
          name: sheetName(sid).name,
          epicKey: sheetName(sid).epic_issue_key,
          rows: visible.filter((r) => bucket(r.committed) === id && r.sheetId === sid),
        })),
      }))
      return {
        columns,
        feats: workbookFeats(wb.id),
        total: rows.length,
        shown: visible.length,
        capacity: (() => {
          const committed = visible.filter((r) => r.committed === 1)
          const byOwner = new Map<string, number>()
          for (const r of committed) {
            const o = (r.values['owner'] as { displayName?: string } | null)?.displayName ?? 'unassigned'
            byOwner.set(o, (byOwner.get(o) ?? 0) + 1)
          }
          return { committed: committed.length, byOwner: [...byOwner.entries()].map(([name, n]) => ({ name, n })) }
        })(),
      }
    },
  )

  /** Kanban — committed only (§8.4). */
  /** Tri-state bucket of a row, as filter words. */
  const commitBucket = (c: number | null) => (c === 1 ? 'committed' : c === 0 ? 'deferred' : 'blank')
  const parseCommitFilter = (raw?: string) => (raw ?? '').split(',')
    .filter((x) => ['committed', 'deferred', 'blank'].includes(x))

  const workbookFeats = (wbId: number) => all<{ id: number; summary: string; sheet_id: number; bar_color: string | null }>(
    `SELECT r.id, r.summary, r.sheet_id, r.bar_color FROM row r JOIN sheet s ON s.id=r.sheet_id
       WHERE s.workbook_id=? AND r.level='feat' AND r.deleted_at IS NULL ORDER BY s.position, r.position`, wbId)

  const descendantIds = (rootId: number) => {
    const links = all<{ id: number; parent_row_id: number | null }>(
      'SELECT id, parent_row_id FROM row WHERE deleted_at IS NULL',
    )
    const kids = new Map<number, number[]>()
    for (const r of links) {
      if (!r.parent_row_id) continue
      const list = kids.get(r.parent_row_id) ?? []
      list.push(r.id)
      kids.set(r.parent_row_id, list)
    }
    const keep = new Set<number>()
    const stack = [rootId]
    while (stack.length) {
      const id = stack.pop()!
      for (const c of kids.get(id) ?? []) {
        if (keep.has(c)) continue
        keep.add(c)
        stack.push(c)
      }
    }
    return keep
  }

  /** One epic or several. Includes each epic row and everything under it. */
  const epicScope = (raw: string | undefined, descendants: (id: number) => Set<number>) => {
    const ids = (raw ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0)
    if (!ids.length) return null
    const keep = new Set<number>()
    for (const id of ids) {
      keep.add(id)
      for (const child of descendants(id)) keep.add(child)
    }
    return keep
  }

  app.get<{ Querystring: { labels?: string; owners?: string; sheetId?: string; sheetIds?: string; featIds?: string; pinned?: string; commit?: string; epicId?: string; epicIds?: string } }>(
    '/api/board',
    async (req) => {
      const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
      if (!wb) return { columns: [] }
      const wantLabels = (req.query.labels ?? '').split(',').filter(Boolean)
      const wantOwners = (req.query.owners ?? '').split(',').filter(Boolean)
      // The board is committed work, with no escape hatch: an "include
      // everything" toggle made it stop answering the question it exists for.
      // Scope: any checked subset of epics; empty = every epic.
      const rawIds = (req.query.sheetIds ?? req.query.sheetId ?? '').split(',').map(Number)
      const selectedNone = rawIds.includes(-1)   // explicit "Uncheck all"
      const ids = rawIds.filter((n) => Number.isInteger(n) && n > 0)

      let rows = withHydrateCtx(wb.id, () => all<RowRec>(
        `SELECT r.* FROM row r JOIN sheet s ON s.id=r.sheet_id
          WHERE s.workbook_id=? AND r.deleted_at IS NULL
            AND r.level NOT IN ('feat','epic') ORDER BY s.position, r.position`,
        wb.id,
      ).map(hydrate))
      if (selectedNone) rows = []
      else if (ids.length) rows = rows.filter((r) => ids.includes(r.sheetId))
      const epicKeep = epicScope(req.query.epicIds || req.query.epicId, descendantIds)
      const epicScoped = epicKeep != null
      if (epicKeep) rows = rows.filter((r) => epicKeep.has(r.id))
      // FEAT scoping, same sentinel semantics: -1 = explicitly none.
      const fRaw = (req.query.featIds ?? '').split(',').map(Number)
      if (fRaw.includes(-1)) rows = []
      else {
        const fids = fRaw.filter((n) => Number.isInteger(n) && n > 0)
        if (fids.length) rows = rows.filter((r) => r.feat && fids.includes(r.feat.id))
      }
      // The pinned board is the hand-picked set: pinned cards regardless of
      // commit state — you pinned it because you want eyes on it.
      const pinnedOnly = req.query.pinned === '1'
      if (pinnedOnly) rows = rows.filter((r) => r.pinned)
      // Commit filter (saved per browser): explicit states override each
      // board's default — kanban's committed-only, the pinned board's "any".
      const wantCommit = parseCommitFilter(req.query.commit)
      if (wantCommit.length) rows = rows.filter((r) => wantCommit.includes(commitBucket(r.committed)))

      const visible = rows.filter((r) => {
        // An epic board shows that epic's work. The global board stays committed-only.
        if (!pinnedOnly && !wantCommit.length && !epicScoped && r.committed !== 1) return false
        if (wantLabels.length && !wantLabels.some((l) => r.labels.includes(l))) return false
        if (wantOwners.length) {
          const o = (r.values['owner'] as { name?: string } | null)?.name
          if (!o || !wantOwners.includes(o)) return false
        }
        return true
      })
      // The at-a-glance dashboard: totals per stage plus the states that need
      // eyes (blocked, overdue). Computed over what the filters actually show.
      const doneLike = ['done', 'testing_done', 'automation_done']
      const summary = {
        total: visible.length,
        byStage: Object.fromEntries(STAGES.map((st) => [st, visible.filter((r) => r.stage === st).length])),
        blocked: visible.filter((r) => r.blocked).length,
        overdue: visible.filter((r) => r.overdue).length,
        dueSoon: visible.filter((r) => r.dueSoon).length,
        updated: visible.filter((r) => r.commentedSinceClear).length,
        donePct: visible.length
          ? Math.round((visible.filter((r) => doneLike.includes(r.stage ?? '')).length / visible.length) * 100)
          : 0,
      }
      const statusLabel = (r: { statusName?: string | null; stage: string | null }) => {
        const name = (r.statusName ?? '').trim()
        if (name && !/^(to start|in progress|done|testing pending|testing done|automation done)$/i.test(name)) return name
        const mapped: Record<string, string> = {
          to_start: 'Open', in_progress: 'In Progress', done: 'Resolved',
          testing_pending: 'Need Info', testing_done: 'Resolved', automation_done: 'Resolved',
        }
        return mapped[r.stage ?? ''] ?? 'Open'
      }
      const statusOrder = ['Backlog', 'Open', 'Reopened', 'To Do', 'In Progress', 'Need Info', 'Pending Review', 'Blocked', 'Code Review', 'Pending Merge', 'Concept Commit', 'Execute Commit', 'Code Complete Met', 'Roadmap Gate Met', 'Target Gate Met', 'Commit Gate Met', 'Promotion Gate Met', 'Resolved', 'Closed', 'Done', 'Cancelled']
      const columns = epicScoped
        ? [...new Set(visible.map(statusLabel))]
          .sort((a, b) => {
            const ia = statusOrder.indexOf(a)
            const ib = statusOrder.indexOf(b)
            return (ia < 0 ? 80 : ia) - (ib < 0 ? 80 : ib) || a.localeCompare(b)
          })
          .map((name) => ({
            id: name,
            label: name,
            rows: visible.filter((r) => statusLabel(r) === name)
              .sort((a, b) => Number(b.pinned) - Number(a.pinned)),
          }))
        : STAGES.map((s) => ({
          id: s,
          label: s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()),
          rows: visible.filter((r) => r.stage === s)
            .sort((a, b) => Number(b.pinned) - Number(a.pinned)),
        }))
      return {
        columns,
        summary,
        committedOnly: !epicScoped && wantCommit.length === 0,
        commit: wantCommit,
        scope: ids.length ? 'selection' : 'workbook',
        sheetIds: ids,
        feats: workbookFeats(wb.id),
        shown: visible.length,
        total: rows.length,
        notCommitted: rows.filter((r) => r.committed !== 1).length,
      }
    },
  )

  /** Gantt (§8.5). scope=sheet|global; FEAT-activity rollup for global. */
  app.get<{ Querystring: { sheetId?: string; scope?: string; pull?: string; committedOnly?: string; labels?: string; owners?: string; sheetIds?: string; featIds?: string; epicId?: string; epicIds?: string } }>(
    '/api/gantt',
    async (req) => {
      const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
      if (!wb) return { bars: [], deps: [] }
      const scope = req.query.scope === 'global' ? 'global' : 'sheet'
      const pull = req.query.pull ?? (scope === 'global' ? 'feat' : 'all')

      let rows = withHydrateCtx(wb.id, () => all<RowRec>(
        scope === 'global'
          ? `SELECT r.* FROM row r JOIN sheet s ON s.id=r.sheet_id
               WHERE s.workbook_id=? AND r.deleted_at IS NULL ORDER BY s.position, r.position`
          : `SELECT r.* FROM row r WHERE r.sheet_id=? AND r.deleted_at IS NULL ORDER BY r.position`,
        scope === 'global' ? wb.id : Number(req.query.sheetId ?? 0),
      ).map(hydrate))

      const ganttKeep = epicScope(req.query.epicIds || req.query.epicId, descendantIds)
      if (ganttKeep) rows = rows.filter((r) => ganttKeep.has(r.id))

      // FEAT ancestor of any row — needed to lift dependencies when rolling up
      const parentOf = new Map(rows.map((r) => [r.id, r.parentId]))
      const levelOf = new Map(rows.map((r) => [r.id, r.level]))
      const featOf = (id: number): number | null => {
        let cur: number | null = id
        let guard = 0
        while (cur && guard++ < 10) {
          if (levelOf.get(cur) === 'feat') return cur
          cur = parentOf.get(cur) ?? null
        }
        return null
      }
      const featAncestor = new Map<number, number | null>(rows.map((r) => [r.id, featOf(r.id)]))

      // "Kanban items" mode: the same set the board shows — committed work only,
      // with its parents kept so the bars still nest under something.
      if (req.query.committedOnly === '1') {
        const wantLabels = (req.query.labels ?? '').split(',').filter(Boolean)
        const wantOwners = (req.query.owners ?? '').split(',').filter(Boolean)
        const keep = new Set<number>()
        for (const r of rows) {
          if (r.level === 'feat' || r.level === 'epic') continue
          if (r.committed !== 1) continue
          if (wantLabels.length && !wantLabels.some((l) => r.labels.includes(l))) continue
          if (wantOwners.length) {
            const o = (r.values['owner'] as { name?: string } | null)?.name
            if (!o || !wantOwners.includes(o)) continue
          }
          keep.add(r.id)
          // keep the ancestors so the tree still reads
          let p = r.parentId
          let guard = 0
          while (p && guard++ < 10) { keep.add(p); p = rows.find((x) => x.id === p)?.parentId ?? null }
        }
        rows = rows.filter((r) => keep.has(r.id))
      }

      // ---- data filters: epic / FEAT / label / owner ----------------------
      // A matching task keeps its ancestors, so the tree never shows orphans.
      const gRaw = (req.query.sheetIds ?? '').split(',').map(Number)
      const fRaw = (req.query.featIds ?? '').split(',').map(Number)
      const fSheets = gRaw.filter((n) => n > 0)
      const fFeats = fRaw.filter((n) => n > 0)
      if (gRaw.includes(-1) || fRaw.includes(-1)) rows = []   // explicit none
      const fLabels2 = (req.query.labels ?? '').split(',').filter(Boolean)
      const fOwners2 = (req.query.owners ?? '').split(',').filter(Boolean)
      if (fSheets.length) rows = rows.filter((r) => fSheets.includes(r.sheetId))
      if (fFeats.length) {
        // the chosen FEATs' whole subtrees, plus their epic rows for context
        const keep = new Set<number>()
        for (const r of rows) {
          const fid = r.level === 'feat' ? r.id : featAncestor.get(r.id) ?? null
          if (fid && fFeats.includes(fid)) keep.add(r.id)
        }
        for (const r of rows) if (r.level === 'epic' && rows.some((x) => keep.has(x.id) && x.sheetId === r.sheetId)) keep.add(r.id)
        rows = rows.filter((r) => keep.has(r.id))
      }
      if (fLabels2.length || fOwners2.length) {
        const leafOk = (r: ReturnType<typeof hydrate>) => {
          if (fLabels2.length && !fLabels2.some((l) => r.labels.includes(l))) return false
          if (fOwners2.length) {
            const o = (r.values['owner'] as { name?: string } | null)?.name
            if (!o || !fOwners2.includes(o)) return false
          }
          return true
        }
        const keep = new Set<number>()
        for (const r of rows) {
          if (r.level === 'epic' || r.level === 'feat') continue
          if (!leafOk(r)) continue
          keep.add(r.id)
          let pid = r.parentId
          let guard = 0
          while (pid && guard++ < 10) { keep.add(pid); pid = rows.find((x) => x.id === pid)?.parentId ?? null }
        }
        rows = rows.filter((r) => keep.has(r.id))
      }

      if (pull === 'feat') rows = rows.filter((r) => r.level === 'feat')

      const ids = new Set(rows.map((r) => r.id))
      const raw = all<{ id: number; succ_row_id: number; pred_row_id: number; dep_type: string; lag: number; cross_sheet: number }>(
        'SELECT id, succ_row_id, pred_row_id, dep_type, lag, cross_sheet FROM row_dependency',
      )

      let deps: Array<{ id: number; from: number; to: number; type: string; lag: number; crossSheet: boolean; inView: boolean; lifted?: boolean }>
      if (pull === 'feat') {
        // Roll dependencies up to their FEAT ancestors, so a TASK→TASK link across
        // two epics still draws as the FEAT→FEAT line it effectively is. Without
        // this, the global FEAT view — the one surface where a cross-epic
        // dependency should be visible — would show no edges at all (§8.5).
        const seen = new Set<string>()
        deps = []
        for (const d of raw) {
          const from = featAncestor.get(d.pred_row_id) ?? null
          const to = featAncestor.get(d.succ_row_id) ?? null
          if (!from || !to || from === to) continue       // intra-FEAT links vanish, correctly
          if (!ids.has(to)) continue
          const key = `${from}->${to}`
          if (seen.has(key)) continue
          seen.add(key)
          const sameSheet =
            get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', from)?.sheet_id ===
            get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', to)?.sheet_id
          const lifted = d.pred_row_id !== from || d.succ_row_id !== to
          deps.push({
            id: d.id, from, to, type: d.dep_type, lag: d.lag,
            crossSheet: !sameSheet, inView: ids.has(from), lifted,
          })
        }
      } else {
        // in-view edges draw fully; out-of-view ones become inbound stubs (§8.5)
        deps = raw
          .filter((d) => ids.has(d.succ_row_id))
          .map((d) => ({
            id: d.id, from: d.pred_row_id, to: d.succ_row_id, type: d.dep_type,
            lag: d.lag, crossSheet: !!d.cross_sheet, inView: ids.has(d.pred_row_id),
          }))
      }

      return {
        scope, pull,
        sheets: all('SELECT id,name,short_code,epic_issue_key,color FROM sheet WHERE workbook_id=? ORDER BY position', wb.id),
        bars: rows.map((r, i) => ({
          ...r,
          epicColor: get<{ color: string | null }>('SELECT color FROM sheet WHERE id=?', r.sheetId)?.color
            ?? `epic-${(i % 6) + 1}`,
        })),
        deps,
        holidays: all<{ date: string; label: string | null }>(
          'SELECT date, label FROM calendar_exception WHERE working=0 ORDER BY date',
        ),
        // the unfiltered FEAT list, so the picker can offer what is hidden
        feats: all<{ id: number; summary: string; sheet_id: number; bar_color: string | null }>(
          scope === 'global'
            ? `SELECT r.id, r.summary, r.sheet_id, r.bar_color FROM row r JOIN sheet s ON s.id=r.sheet_id
                 WHERE s.workbook_id=? AND r.level='feat' AND r.deleted_at IS NULL ORDER BY s.position, r.position`
            : `SELECT id, summary, sheet_id, bar_color FROM row WHERE sheet_id=? AND level='feat' AND deleted_at IS NULL ORDER BY position`,
          scope === 'global' ? wb.id : Number(req.query.sheetId ?? 0),
        ),
        criticalCount: rows.filter((r) => r.critical).length,
        undated: rows.filter((r) => !r.start && !r.eta).length,
        overdueCount: rows.filter((r) => r.overdue).length,
        committedOnly: req.query.committedOnly === '1',
      }
    },
  )

  app.post('/api/schedule/recompute', async () => {
    const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
    if (!wb) return { ok: false }
    const res = recompute(wb.id)
    return { ok: true, ...res }
  })

  /* ---------------- Jira push payloads: integration-ready JSON ------------ */

  /**
   * Every push, expressed as the exact Jira REST calls it implies — method,
   * path, JSON body (§6.4/§6.5). Unresolved instance ids appear as their
   * __TODO_*__ placeholders, so the file doubles as the integration map:
   * replay these against a real Jira once the ids in config/jira.instance.ts
   * are filled in.
   */
  app.get<{ Querystring: { rowId?: string; sheetId?: string; save?: string } }>(
    '/api/push/payloads',
    async (req, reply) => {
      const wb = get('SELECT 1 FROM workbook LIMIT 1')
      if (!wb) return reply.code(404).send({ error: { code: 'no_workbook', message: 'No workbook' } })
      const { ops, skipped, groups } = gatherPushOps({
        rowId: Number(req.query.rowId ?? 0) || null,
        sheetId: Number(req.query.sheetId ?? 0) || null,
      })
      const doc = {
        generatedAt: new Date().toISOString(),
        note: 'Replay against Jira DC REST v2, group by group, seq order inside a group. One Chia change can be several Jira calls. __TODO_*__ values come from config/jira.instance.ts (`npm run jira:doctor -- --write`); WHERE each Chia field lands is config/jira.mapping.ts (GET /api/push/mapping).',
        baseUrlHeaderExample: { authorization: 'Bearer <PAT>', 'content-type': 'application/json' },
        operationCount: ops.length,
        groupCount: groups.length,
        groups,
        operations: ops,
        skipped,
      }
      if (req.query.save === '1') {
        const dir = join(homedir(), 'Downloads')
        let file = join(dir, 'chia-jira-payloads.json')
        let n = 1
        while (existsSync(file)) file = join(dir, `chia-jira-payloads-${n++}.json`)
        writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8')
        return { ok: true, path: file, operationCount: ops.length, groupCount: groups.length }
      }
      return doc
    },
  )

  /** Mandatory-at-creation fields per level — mapping flags + admin override. */
  app.get('/api/required-fields', async () => ({
    note: 'A row cannot be saved while a required field for its level is empty (400 missing_required). Defaults come from config/jira.mapping.ts `required` flags; PUT /api/admin/required-fields overrides per level at runtime. Inheritable fields (component/sub-component) count as filled when the epic provides them.',
    requiredFields: Object.fromEntries(['epic', 'feat', 'task', 'subtask'].map((l) => [l, requiredFor(l)])),
  }))

  /** The effective Chia→Jira field mapping — the integration contract. */
  app.get('/api/push/mapping', async () => ({
    file: 'config/jira.mapping.ts',
    note: 'ONE MAPPING PER ITEM TYPE — EPIC, FEAT, TASK and SUBTASK each carry their own complete rule set (byLevel). Within a type, first matching rule wins (chia key + linkType). Edit the file to retarget a field; the push compiler reads only this mapping. `required: true` makes a field mandatory at creation for that type.',
    legend: {
      field: 'native key inside the create/update fields{}',
      namefield: '{ name: value } wrapper (assignee, priority on DC)',
      customfield: 'customfield_* id — __TODO_*__ until jira:doctor fills it',
      label: 'folded into the labels array (template, {value})',
      comment: 'a SEPARATE POST /issue/{key}/comment call',
      transition: 'a SEPARATE POST /issue/{key}/transitions call',
      issuelink: 'a SEPARATE POST /issueLink call',
      skip: 'stays local to Chia; reason reported in payloads.skipped',
    },
    byLevel: MAPPING_BY_LEVEL,
    rules: MAPPING,
  }))

  /* ---------------- export (§9): the full picture, one row per item ------- */

  app.get<{ Querystring: { sheetId?: string; format?: string; scope?: string; view?: string; labels?: string; owners?: string; sheetIds?: string; featIds?: string; commit?: string; pinned?: string; save?: string; epicId?: string; epicIds?: string } }>(
    '/api/export',
    async (req, reply) => {
      const fmt = (req.query.format ?? 'csv').toLowerCase()
      // Each tab downloads exactly what it shows: view=board|pinned|commit
      // reproduces that tab's filtering; otherwise sheet/workbook scope.
      const view = ['board', 'pinned', 'commit'].includes(req.query.view ?? '') ? req.query.view : null
      const scope = view || req.query.scope === 'workbook' ? 'workbook' : 'sheet'
      const sheets = scope === 'workbook'
        ? all<{ id: number; name: string; epic_issue_key: string | null }>(
            'SELECT id,name,epic_issue_key FROM sheet WHERE archived_at IS NULL ORDER BY position')
        : all<{ id: number; name: string; epic_issue_key: string | null }>(
            'SELECT id,name,epic_issue_key FROM sheet WHERE id=?', Number(req.query.sheetId ?? 0))
      if (!sheets.length) return reply.code(404).send({ error: { code: 'not_found', message: 'No such sheet' } })

      const fLabels = (req.query.labels ?? '').split(',').filter(Boolean)
      const fOwners = (req.query.owners ?? '').split(',').filter(Boolean)
      const fSheets = (req.query.sheetIds ?? '').split(',').map(Number).filter((n) => n > 0)
      const featRaw = (req.query.featIds ?? '').split(',').map(Number)
      const featNone = featRaw.includes(-1)
      const fFeats = featRaw.filter((n) => Number.isInteger(n) && n > 0)
      const fCommit = parseCommitFilter(req.query.commit)
      const epicKeep = epicScope(req.query.epicIds || req.query.epicId, descendantIds)
      const matchesFieldFilters = (r: ReturnType<typeof hydrate>): boolean => {
        if (fLabels.length && !fLabels.some((l) => r.labels.includes(l))) return false
        if (fOwners.length) {
          const o = (r.values['owner'] as { name?: string } | null)?.name
          if (!o || !fOwners.includes(o)) return false
        }
        if (fCommit.length && !fCommit.includes(commitBucket(r.committed))) return false
        return true
      }
      const underSelectedFeat = (r: ReturnType<typeof hydrate>): boolean => {
        if (featNone) return r.level !== 'feat' && !r.feat
        if (!fFeats.length) return true
        if (r.level === 'feat') return fFeats.includes(r.id)
        return !!(r.feat && fFeats.includes(r.feat.id))
      }
      const tabKeeps = (r: ReturnType<typeof hydrate>): boolean => {
        if (!view) return true
        if (r.level === 'epic' || r.level === 'feat') return false     // boards show tasks
        if (epicKeep && !epicKeep.has(r.id)) return false
        if (fSheets.length && !fSheets.includes(r.sheetId)) return false
        if (featNone || fFeats.length) {
          if (featNone || !(r.feat && fFeats.includes(r.feat.id))) return false
        }
        if (!matchesFieldFilters(r)) return false
        if (view === 'pinned') return r.pinned
        // An epic board shows that epic's work. The global board stays committed-only.
        if (view === 'board') return fCommit.length > 0 || epicKeep != null || r.committed === 1
        return true   // commit board: all three states, its column says which
      }

      const pick = (v: unknown): string => {
        if (v == null) return ''
        if (Array.isArray(v)) return v.map((x) => (x as { value?: string; label?: string; id?: string }).value ?? (x as { label?: string }).label ?? (x as { id?: string }).id ?? '').join('; ')
        if (typeof v === 'object') {
          const o = v as { displayName?: string; value?: string; title?: string }
          return o.displayName ?? o.value ?? o.title ?? ''
        }
        return String(v)
      }
      const dstamp = (t: number | null | undefined) => (t ? new Date(t).toISOString().slice(0, 10) : '')

      type Out = Record<string, string | number>
      const data: Out[] = []
      const exportWbId = get<{ workbook_id: number }>('SELECT workbook_id FROM sheet WHERE id=?', sheets[0]!.id)?.workbook_id ?? 0
      const chosen: Array<{ sh: (typeof sheets)[number]; r: ReturnType<typeof hydrate> }> = []
      withHydrateCtx(exportWbId, () => {
      for (const sh of sheets) {
        let list = sheetRows(sh.id)
        if (!view) {
          if (epicKeep) list = list.filter((r) => epicKeep.has(r.id) && r.level !== 'epic')
          list = list.filter(underSelectedFeat)
          if (fLabels.length || fOwners.length || fCommit.length) {
            const byId = new Map(list.map((r) => [r.id, r]))
            const keep = new Set<number>()
            for (const r of list) {
              if (!matchesFieldFilters(r)) continue
              keep.add(r.id)
              let p = r.parentId
              while (p && byId.has(p)) { keep.add(p); p = byId.get(p)!.parentId }
            }
            list = list.filter((r) => keep.has(r.id))
          }
        } else {
          list = list.filter(tabKeeps)
        }
        for (const r of list) chosen.push({ sh, r })
      }
      for (const { sh, r } of chosen) {
          // every comment, author-stamped — the standup record travels with the file
          const comments = all<{ author_display: string | null; author_name: string | null; body: string; at: number | null }>(
            `SELECT author_display, author_name, body, COALESCE(jira_created_at, created_at) at
               FROM comment WHERE row_id=? ORDER BY at`, r.id,
          )
          const commentText = comments
            .map((c) => `[${c.author_display ?? c.author_name ?? '—'} ${dstamp(c.at)}] ${c.body}`)
            .join('\n')
          // testing / automation state via the spawn ledger
          const spawns = all<{ template_id: string; created_issue_key: string | null; created_row_id: number | null }>(
            "SELECT template_id, created_issue_key, created_row_id FROM spawn_record WHERE source_row_id=? AND status='done'", r.id,
          )
          const spawnCell = (tpl: string) => {
            const sp = spawns.find((x) => x.template_id === tpl)
            if (!sp) return ''
            const st = sp.created_row_id
              ? get<{ stage: string | null }>('SELECT stage FROM row WHERE id=?', sp.created_row_id)?.stage
              : null
            return `${sp.created_issue_key ?? ''}${st ? ` (${st.replace(/_/g, ' ')})` : ''}`.trim()
          }
          const testing = spawnCell('testing')
          const tested = r.stage === 'testing_done' || r.stage === 'automation_done'
            || /testing_done|automation_done/.test(testing) ? 'yes' : (testing ? 'in progress' : '')

          data.push({
            ...(view ? {
              'Board column': view === 'commit'
                ? (r.committed === 1 ? 'Committed' : r.committed === 0 ? 'Deferred' : 'Undecided')
                : (r.stage ?? 'to_start').replace(/_/g, ' '),
            } : {}),
            Epic: sh.epic_issue_key ?? sh.name,
            '#': r.serial ?? '',
            Level: r.level.toUpperCase(),
            Key: r.issueKey ?? '',
            Summary: r.summary,
            Description: r.description ?? '',
            Stage: r.stage?.replace(/_/g, ' ') ?? '',
            Blocked: r.blocked ? 'yes' : '',
            'Date missed': r.overdue ? `yes — ${r.overdueDays}d late` : '',
            // tri-state survives: committed / deferred / blank, never a boolean
            Commit: r.committed === 1 ? 'committed' : r.committed === 0 ? 'deferred' : '',
            Pinned: r.pinned ? 'yes' : '',
            Priority: pick(r.values['priority']),
            Component: pick(r.values['component']),
            'Sub-component': pick(r.values['subcomponent']),
            KPI: pick(r.values['kpi_alignment']),
            'Main owner': pick(r.values['owner']),
            'Co-owner': pick(r.values['co_owner']),
            Reviewer: pick(r.values['reviewer']),
            Predecessors: r.predecessors.map((p) => p.token + (p.type === 'FS' ? '' : p.type) + (p.lag ? `+${p.lag}d` : '')).join(', '),
            'Duration (d)': r.duration ?? '',
            Start: r.start ?? '',
            End: r.end ?? '',
            ETA: r.eta ?? '',
            Testing: testing,
            Tested: tested,
            Automation: spawnCell('automation'),
            Links: ((r.values['links'] as Array<{ type: string; url: string }> | null) ?? [])
              .map((l) => `${l.type}: ${l.url}`).join('\n'),
            Labels: r.labels.join(' '),
            Critical: r.critical ? 'yes' : '',
            'Slack (d)': r.slack ?? '',
            'Due soon': r.dueSoon ? `in ${r.dueInDays}d` : '',
            'Schedule mode': r.scheduleMode,
            'Updated since standup clear': r.commentedSinceClear ? 'yes' : '',
            'Last comment at': dstamp(r.lastCommentAt),
            'Sync state': r.syncState,
            'Comment count': r.comments,
            Comments: commentText,
          })
          // Every admin-added column rides along too — nothing a column holds
          // is allowed to vanish in an export. Inherited values say so.
          const COVERED = new Set(['priority', 'component', 'subcomponent', 'kpi_alignment',
            'owner', 'co_owner', 'reviewer', 'links', 'labels', 'summary', 'description'])
          for (const [key, val] of Object.entries(r.values)) {
            if (COVERED.has(key) || val == null) continue
            const label = get<{ label: string }>('SELECT label FROM field_def WHERE key=? LIMIT 1', key)?.label ?? key
            data[data.length - 1]![label] = pick(val)
          }
          for (const k of ['component', 'subcomponent'] as const) {
            const inh = (r.inheritedFrom ?? {})[k]
            if (inh) {
              const col = k === 'component' ? 'Component' : 'Sub-component'
              data[data.length - 1]![col] = `${pick(r.values[k])} (inherited from ${inh.level})`
            }
          }
      }
      })

      // ?save=1 → write straight into the user's Downloads folder. This app
      // runs on the user's own machine, and browser download managers (and
      // especially automation profiles) are the single least reliable link in
      // the chain — a file on disk with a printed path cannot be argued with.
      const saveLocal = req.query.save === '1'
      const name = view === 'board' ? 'kanban-board'
        : view ? `${view}-board`
        : scope === 'workbook' ? 'workbook'
        : sheets[0]!.name.replace(/\W+/g, '-').toLowerCase()
      const send = (body: string, type: string, ext: string) => {
        if (saveLocal) {
          const dir = join(homedir(), 'Downloads')
          let file = join(dir, `chia-${name}.${ext}`)
          let n = 1
          while (existsSync(file)) file = join(dir, `chia-${name}-${n++}.${ext}`)
          writeFileSync(file, body, 'utf8')
          return reply.send({ ok: true, path: file, bytes: Buffer.byteLength(body, 'utf8') })
        }
        return reply.header('content-type', type)
          .header('content-disposition', `attachment; filename="chia-${name}.${ext}"`)
          .send(body)
      }
      const cols = [...new Set(data.flatMap((d) => Object.keys(d)))]

      if (fmt === 'json') {
        return send(JSON.stringify({ exportedAt: new Date().toISOString(), scope, rows: data }, null, 2), 'application/json', 'json')
      }
      if (fmt === 'md' || fmt === 'markdown') {
        const lines: string[] = []
        let epic = ''
        for (const d of data) {
          if (String(d['Epic']) !== epic) { epic = String(d['Epic']); lines.push(`\n## ${epic}\n`) }
          if (d['Level'] === 'EPIC') continue
          const indent = d['Level'] === 'FEAT' ? '' : d['Level'] === 'TASK' ? '  ' : '    '
          const box = d['Stage'] === 'done' || String(d['Stage']).endsWith('done') ? 'x' : ' '
          const span = d['Start'] || d['ETA'] ? `, ${d['Start'] || '—'}→${d['ETA'] || d['End'] || '—'}` : ''
          lines.push(`${indent}- [${box}] **${d['Key'] || '—'}** ${d['Summary']}  _(${d['Stage']}${d['Main owner'] ? ', ' + d['Main owner'] : ''}${span}${d['Date missed'] ? ', LATE' : ''})_`)
        }
        return send(`# Chia export\n${lines.join('\n')}\n`, 'text/markdown; charset=utf-8', 'md')
      }
      if (fmt === 'html') {
        const escape = (x: unknown) => String(x ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!))
        const body = `<!doctype html><meta charset="utf-8"><title>Chia export</title>
<style>body{font:12px -apple-system,system-ui,sans-serif;margin:20px}table{border-collapse:collapse}
th,td{border:1px solid #d1d9e0;padding:3px 6px;text-align:left;vertical-align:top;max-width:340px}
th{background:#f6f8fa;position:sticky;top:0}tr.epic{font-weight:600;background:#f6f8fa}
td{white-space:pre-wrap}@media print{@page{size:landscape}}</style>
<h1>Chia export</h1><p>${new Date().toISOString()}</p>
<table><thead><tr>${cols.map((c) => `<th>${escape(c)}</th>`).join('')}</tr></thead><tbody>
${data.map((d) => `<tr${d['Level'] === 'EPIC' ? ' class="epic"' : ''}>${cols.map((c) => `<td>${escape(d[c])}</td>`).join('')}</tr>`).join('\n')}
</tbody></table>`
        return send(body, 'text/html; charset=utf-8', 'html')
      }
      // CSV / TSV — multi-line cells (comments, links) survive via quoting
      const sep = fmt === 'tsv' ? '\t' : ','
      const q = (x: unknown) => {
        const v = String(x ?? '')
        return /[",\n\t]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
      }
      const csv = [cols.join(sep), ...data.map((d) => cols.map((c) => q(d[c])).join(sep))].join('\n')
      return send(csv, `text/${fmt === 'tsv' ? 'tab-separated-values' : 'csv'}; charset=utf-8`, fmt === 'tsv' ? 'tsv' : 'csv')
    },
  )

  /** Demo mode refuses pushes, so demo state can't look like it reached Jira. */
  app.post<{ Body: { rowId?: number; sheetId?: number } }>('/api/push', async (req, reply) => {
    if (isDemo()) {
      return reply.code(409).send({
        error: {
          code: 'demo_mode',
          message: 'Demo mode: nothing is pushed to Jira. Connect a Jira instance in the admin dashboard to enable pushing.',
        },
      })
    }
    if (!jiraReady()) {
      return reply.code(501).send({ error: { code: 'not_implemented', message: 'Push lands in M4 — see docs/SPEC.md §6.6' } })
    }
    const { ops } = gatherPushOps({ rowId: req.body?.rowId ?? null, sheetId: req.body?.sheetId ?? null })
    const result = await applyOps(ops)
    return { ...result, live: true }
  })

  app.post<{ Body: { rowId?: number; sheetId?: number } }>('/api/pull', async (req, reply) => {
    if (isDemo()) {
      return {
        ok: true, pulled: 0, demo: true,
        note: 'Demo mode: there is no Jira instance to pull from. When connected, this refreshes stages, dates, comments and labels from Jira — never overwriting your unpushed edits (§10.2).',
      }
    }
    if (!jiraReady()) {
      return reply.code(501).send({ error: { code: 'not_configured', message: 'Jira is not connected and verified.' } })
    }
    const ids = all<{ id: number }>(
      req.body?.rowId
        ? 'SELECT id FROM row WHERE id=? AND issue_key IS NOT NULL AND deleted_at IS NULL'
        : req.body?.sheetId
          ? 'SELECT id FROM row WHERE sheet_id=? AND issue_key IS NOT NULL AND deleted_at IS NULL'
          : 'SELECT id FROM row WHERE issue_key IS NOT NULL AND deleted_at IS NULL',
      ...(req.body?.rowId ? [req.body.rowId] : req.body?.sheetId ? [req.body.sheetId] : []),
    ).map((r) => r.id)
    return { ok: true, live: true, ...(await pullIssues(ids)) }
  })
}

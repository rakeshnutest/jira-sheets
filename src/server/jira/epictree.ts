/**
 * Pull the Jira issues that belong to one epic into the sheet.
 * Story → FEAT under the epic. Task → TASK under its story, or under the
 * epic when Jira only set Epic Link. Sub-task → under its parent.
 */
import { all, get, run, tx, now } from '../db/index.ts'
import { request } from './client.ts'
import { stageFromStatus } from './apply.ts'
import { recompute } from '../schedule.ts'

type Issue = {
  key: string
  fields?: {
    summary?: string
    description?: string | null
    status?: { name?: string }
    issuetype?: { name?: string; subtask?: boolean }
    parent?: { key?: string }
    priority?: { name?: string }
    labels?: string[]
    assignee?: { name?: string; displayName?: string } | null
    reporter?: { name?: string; displayName?: string } | null
    duedate?: string | null
    resolutiondate?: string | null
    updated?: string
    components?: Array<{ name?: string }>
    fixVersions?: Array<{ name?: string }>
  }
}

const EPIC_LINK = 'customfield_10361'
const PAGE = 100
const CAP = 400

function levelOf(issue: Issue): 'feat' | 'task' | 'bug' | 'subtask' | null {
  const name = issue.fields?.issuetype?.name ?? ''
  if (issue.fields?.issuetype?.subtask || name === 'Sub-task') return 'subtask'
  if (name === 'Story') return 'feat'
  if (name === 'Bug') return 'bug'
  if (name === 'Task') return 'task'
  return null
}

function stageOf(name: string | undefined): { stage: string; cat: string } {
  const stage = stageFromStatus(name) ?? 'to_start'
  const cat = stage === 'to_start' ? 'new' : stage === 'done' || stage.endsWith('done') ? 'done' : 'indeterminate'
  return { stage, cat }
}

function text(v: unknown): string | null {
  if (v == null || v === '') return null
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s.slice(0, 8000)
}

async function searchAll(jql: string): Promise<Issue[]> {
  const out: Issue[] = []
  let startAt = 0
  while (out.length < CAP) {
    const page = await request<{ issues?: Issue[]; total?: number }>('/search', {
      query: {
        jql, startAt, maxResults: PAGE,
        fields: 'summary,description,status,issuetype,parent,priority,labels,assignee,reporter,duedate,resolutiondate,updated,components,fixVersions',
      },
    })
    const issues = page.issues ?? []
    out.push(...issues)
    const total = page.total ?? out.length
    startAt += issues.length
    if (!issues.length || startAt >= total) break
  }
  return out
}

export async function pullEpicTree(epicRowId: number): Promise<{
  created: number
  updated: number
  feats: number
  tasks: number
  bugs: number
  subtasks: number
}> {
  const epic = get<{ id: number; sheet_id: number; issue_key: string | null; level: string }>(
    'SELECT id, sheet_id, issue_key, level FROM row WHERE id=? AND deleted_at IS NULL', epicRowId,
  )
  if (!epic) throw Object.assign(new Error('No such epic'), { statusCode: 404 })
  if (epic.level !== 'epic') throw Object.assign(new Error('That row is not an epic'), { statusCode: 409 })
  const key = (epic.issue_key ?? '').trim()
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) {
    throw Object.assign(new Error('This epic has no Jira key to pull from'), { statusCode: 409 })
  }

  const linked = await searchAll(`cf[${EPIC_LINK.slice('customfield_'.length)}] = ${key} ORDER BY key ASC`)
  const parents = linked.filter((i) => {
    const level = levelOf(i)
    return level === 'feat' || level === 'task' || level === 'bug'
  })
  const parentKeys = parents.map((i) => i.key).filter((k) => /^[A-Z][A-Z0-9]+-\d+$/.test(k))
  const subs: Issue[] = []
  for (let i = 0; i < parentKeys.length; i += 40) {
    const batch = parentKeys.slice(i, i + 40)
    const found = await searchAll(`parent in (${batch.join(',')}) AND issuetype = "Sub-task" ORDER BY key ASC`)
    subs.push(...found)
  }

  const ordered = [
    ...parents.filter((i) => levelOf(i) === 'feat'),
    ...parents.filter((i) => levelOf(i) === 'task' || levelOf(i) === 'bug'),
    ...subs.filter((i) => levelOf(i) === 'subtask'),
  ]

  const keyToId = new Map<string, number>([[key, epic.id]])
  let created = 0, updated = 0, feats = 0, tasks = 0, bugs = 0, subtasks = 0
  const wb = get<{ workbook_id: number }>('SELECT workbook_id FROM sheet WHERE id=?', epic.sheet_id)?.workbook_id ?? 0

  tx(() => {
    ensureSyncColumns(wb)
    let pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM row WHERE sheet_id=?', epic.sheet_id)?.m ?? 0) + 1
    const usedColors = new Set(all<{ bar_color: string | null }>(
      "SELECT DISTINCT bar_color FROM row WHERE sheet_id=? AND level='feat' AND deleted_at IS NULL", epic.sheet_id,
    ).map((r) => r.bar_color).filter(Boolean) as string[])
    const palette = Array.from({ length: 8 }, (_, i) => `feat-${i + 1}`)

    for (const issue of ordered) {
      const level = levelOf(issue)
      if (!level) continue
      const parentKey = issue.fields?.parent?.key
      let parentId = parentKey ? keyToId.get(parentKey) ?? null : null
      if (level === 'feat') parentId = epic.id
      else if ((level === 'task' || level === 'bug') && !parentId) parentId = epic.id
      else if (level === 'subtask' && !parentId) continue
      if (!parentId) continue

      const summary = (issue.fields?.summary ?? '').trim() || issue.key
      const description = text(issue.fields?.description)
      const statusName = issue.fields?.status?.name ?? 'Open'
      const { stage, cat } = stageOf(statusName)
      const dates = jiraDates(issue)
      const remoteAt = Date.parse(issue.fields?.updated ?? '')
      const existing = get<{ id: number; sync_state: string }>(
        'SELECT id, sync_state FROM row WHERE issue_key=? AND deleted_at IS NULL', issue.key,
      )
      let rowId: number
      if (existing) {
        if (existing.sync_state === 'synced') {
          run(
            `UPDATE row SET level=?, summary=?, description=?, stage=?, status_name=?, status_category=?,
               remote_updated_at=?, updated_at=?
             WHERE id=?`,
            level, summary, description, stage, statusName, cat,
            Number.isFinite(remoteAt) ? remoteAt : null, now(), existing.id,
          )
          applyJiraDates(existing.id, issue.fields?.duedate ?? null, issue.fields?.resolutiondate ?? null, statusName)
          mirrorFields(existing.id, wb, issue)
        }
        rowId = existing.id
        updated++
      } else {
        let bar: string | null = null
        if (level === 'feat') {
          bar = palette.find((c) => !usedColors.has(c)) ?? palette[usedColors.size % palette.length]!
          usedColors.add(bar)
        } else if (level === 'bug') bar = 'feat-6'
        else bar = get<{ bar_color: string | null }>('SELECT bar_color FROM row WHERE id=?', parentId)?.bar_color ?? null
        run(
          `INSERT INTO row (sheet_id,level,parent_row_id,position,summary,description,issue_key,stage,status_name,
             status_category,duration,duration_unit,schedule_mode,constraint_kind,constraint_date,
             computed_start,computed_end,is_milestone,bar_color,sync_state,remote_updated_at,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,NULL,'d',?,?,?,?,?,?,?,'synced',?,?,?)`,
          epic.sheet_id, level, parentId, pos++,
          summary, description, issue.key,
          stage, statusName, cat,
          dates.mode, dates.kind, dates.date,
          dates.start, dates.end, dates.milestone,
          bar, Number.isFinite(remoteAt) ? remoteAt : null, now(), now(),
        )
        rowId = get<{ id: number }>('SELECT id FROM row ORDER BY id DESC LIMIT 1')!.id
        mirrorFields(rowId, wb, issue)
        created++
        if (level === 'feat') feats++
        else if (level === 'bug') bugs++
        else if (level === 'task') tasks++
        else subtasks++
      }
      keyToId.set(issue.key, rowId)
    }
    run('UPDATE row SET serial=NULL WHERE sheet_id=?', epic.sheet_id)
    const rows = all<{ id: number }>(
      'SELECT id FROM row WHERE sheet_id=? AND deleted_at IS NULL ORDER BY position, id', epic.sheet_id,
    )
    rows.forEach((r, i) => run('UPDATE row SET serial=? WHERE id=?', i + 1, r.id))
  })
  try { recompute(wb) } catch { /* undated rows stay undated; a schedule miss does not drop the pull */ }
  return { created, updated, feats, tasks, bugs, subtasks }
}

/**
 * A Jira due date (or the resolution day of a finished issue) is the ETA.
 * When Jira has no date, a row that was pinned to an old due date is released
 * so predecessor and duration can schedule it. A row already scheduled that
 * way is left alone.
 */
export function applyJiraDates(rowId: number, due: string | null, resolved: string | null, statusName: string | null) {
  const stage = stageFromStatus(statusName ?? undefined) ?? 'to_start'
  const day = (due ?? '').slice(0, 10) || (stage === 'done' ? (resolved ?? '').slice(0, 10) : '')
  if (day) {
    run(
      `UPDATE row SET computed_start=?, computed_end=?, schedule_mode='manual', constraint_kind='fixed',
         constraint_date=?, is_milestone=1 WHERE id=?`,
      day, day, day, rowId,
    )
    return
  }
  const cur = get<{ duration: number | null; schedule_mode: string }>(
    'SELECT duration, schedule_mode FROM row WHERE id=?', rowId,
  )
  if (!cur || cur.schedule_mode !== 'manual') return
  run(
    `UPDATE row SET schedule_mode='auto', constraint_kind='asap', constraint_date=NULL,
       is_milestone=0, computed_start=NULL, computed_end=NULL WHERE id=?`,
    rowId,
  )
}

/** Due date wins. A resolution date is the end for a finished issue. Otherwise the row stays undated. */
function jiraDates(issue: Issue): { start: string | null; end: string | null; mode: string; kind: string; date: string | null; milestone: number } {
  const due = issue.fields?.duedate ?? null
  const resolved = (issue.fields?.resolutiondate ?? '').slice(0, 10) || null
  const day = due || (stageOf(issue.fields?.status?.name).stage === 'done' ? resolved : null)
  if (!day) return { start: null, end: null, mode: 'auto', kind: 'asap', date: null, milestone: 0 }
  return { start: day, end: day, mode: 'manual', kind: 'fixed', date: day, milestone: 1 }
}

function ensureSyncColumns(workbookId: number) {
  const cols: Array<[string, string, string, string]> = [
    ['fix_version', 'Fix Version/s', 'text', '["epic","feat","task","bug","subtask"]'],
    ['reporter', 'Reporter', 'user', '["epic","feat","task","bug","subtask"]'],
  ]
  for (const [key, label, kind, levels] of cols) {
    const have = get<{ id: number }>('SELECT id FROM field_def WHERE workbook_id=? AND key=?', workbookId, key)
    if (have) {
      run('UPDATE field_def SET levels=? WHERE id=?', levels, have.id)
      continue
    }
    const pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM field_def WHERE workbook_id=?', workbookId)?.m ?? -1) + 1
    run(
      `INSERT INTO field_def (workbook_id,key,label,kind,levels,position,width,hidden,config)
       VALUES (?,?,?,?,?,?,?,0,'{}')`,
      workbookId, key, label, kind, levels, pos, 140,
    )
  }
}

function putCell(rowId: number, workbookId: number, key: string, value: unknown) {
  if (value == null || value === '') return
  const fid = get<{ id: number }>('SELECT id FROM field_def WHERE workbook_id=? AND key=?', workbookId, key)?.id
  if (!fid) return
  run(
    `INSERT INTO cell (row_id,field_id,value,dirty,rev,updated_at) VALUES (?,?,?,0,1,?)
     ON CONFLICT(row_id,field_id) DO UPDATE SET value=excluded.value, remote_value=excluded.value, dirty=0, updated_at=excluded.updated_at
     WHERE cell.dirty=0`,
    rowId, fid, JSON.stringify(value), now(),
  )
}

function mirrorFields(rowId: number, workbookId: number, issue: Issue) {
  const f = issue.fields
  if (!f) return
  if (f.priority?.name) putCell(rowId, workbookId, 'priority', { id: f.priority.name, value: f.priority.name })
  if (f.assignee?.name) {
    putCell(rowId, workbookId, 'owner', { name: f.assignee.name, displayName: f.assignee.displayName ?? f.assignee.name })
  }
  if (f.reporter?.name) {
    putCell(rowId, workbookId, 'reporter', { name: f.reporter.name, displayName: f.reporter.displayName ?? f.reporter.name })
  }
  const comp = (f.components ?? []).map((c) => c.name).filter(Boolean).join(', ')
  if (comp) putCell(rowId, workbookId, 'component', { id: comp, value: comp })
  const fix = (f.fixVersions ?? []).map((v) => v.name).filter(Boolean).join(', ')
  if (fix) putCell(rowId, workbookId, 'fix_version', fix)
  const pending = get<{ n: number }>('SELECT COUNT(*) n FROM row_label WHERE row_id=? AND pending_op IS NOT NULL', rowId)?.n ?? 0
  if (!pending) {
    run('DELETE FROM row_label WHERE row_id=?', rowId)
    for (const name of f.labels ?? []) {
      if (!name || /\s/.test(name)) continue
      run('INSERT INTO row_label (row_id, name) VALUES (?,?) ON CONFLICT(row_id, name) DO NOTHING', rowId, name)
    }
  }
}

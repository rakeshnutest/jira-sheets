/**
 * Pull the Jira issues that belong to one epic into the sheet.
 * Feature (FEAT-*) and Story → FEAT under the epic. A task linked to one of
 * those sits under the FEAT. A task with only the epic link stays under the
 * epic. Sub-task → under its parent.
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
    customfield_43377?: string | null
    customfield_15564?: string | null
    customfield_32461?: string | null
    updated?: string
    components?: Array<{ name?: string }>
    fixVersions?: Array<{ name?: string }>
    issuelinks?: Array<{
      inwardIssue?: { key?: string; fields?: { issuetype?: { name?: string } } }
      outwardIssue?: { key?: string; fields?: { issuetype?: { name?: string } } }
    }>
  }
}

const FIELDS = 'summary,description,status,issuetype,parent,priority,labels,assignee,reporter,duedate,resolutiondate,updated,components,fixVersions,issuelinks,customfield_43377,customfield_15564,customfield_32461'

function linkedOthers(issue: Issue): Array<{ key: string; typeName: string }> {
  const out: Array<{ key: string; typeName: string }> = []
  for (const link of issue.fields?.issuelinks ?? []) {
    // A parent link carries the child on outwardIssue. Taking only inwardIssue
    // drops that child whenever both sides are present.
    for (const other of [link.inwardIssue, link.outwardIssue]) {
      if (other?.key) out.push({ key: other.key, typeName: other.fields?.issuetype?.name ?? '' })
    }
  }
  return out
}

/** Issue keys already saved under this epic. A later Jira link is invisible to
 *  an epic-link search once the feature itself is not linked on the epic. */
function storedTreeKeys(sheetId: number, epicId: number): { feats: string[]; tasks: string[] } {
  const rows = all<{ id: number; parent_row_id: number | null; level: string; issue_key: string | null }>(
    'SELECT id, parent_row_id, level, issue_key FROM row WHERE sheet_id=? AND deleted_at IS NULL',
    sheetId,
  )
  const kids = new Map<number, typeof rows>()
  for (const r of rows) {
    if (r.parent_row_id == null) continue
    const list = kids.get(r.parent_row_id) ?? []
    list.push(r)
    kids.set(r.parent_row_id, list)
  }
  const feats: string[] = []
  const tasks: string[] = []
  const keyOk = (k: string | null): k is string => !!k && /^[A-Z][A-Z0-9]+-\d+$/.test(k)
  const walk = (id: number) => {
    for (const c of kids.get(id) ?? []) {
      if (keyOk(c.issue_key)) {
        if (c.level === 'feat') feats.push(c.issue_key)
        else if (c.level === 'task' || c.level === 'bug') tasks.push(c.issue_key)
      }
      walk(c.id)
    }
  }
  walk(epicId)
  return { feats, tasks }
}

function isFeatType(typeName: string, key: string): boolean {
  return typeName === 'Feature' || typeName === 'Story' || key.startsWith('FEAT-')
}

const EPIC_LINK = 'customfield_10361'
const PAGE = 100
const CAP = 400

function levelOf(issue: Issue): 'feat' | 'task' | 'bug' | 'subtask' | null {
  const name = issue.fields?.issuetype?.name ?? ''
  if (issue.fields?.issuetype?.subtask || name === 'Sub-task') return 'subtask'
  if (name === 'Story' || name === 'Feature') return 'feat'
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
        fields: FIELDS,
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

/** Feats first, then each feat's tasks, then tasks that sit directly on the epic. */
function relayout(sheetId: number) {
  const rows = all<{ id: number; parent_row_id: number | null; level: string; issue_key: string | null }>(
    'SELECT id, parent_row_id, level, issue_key FROM row WHERE sheet_id=? AND deleted_at IS NULL', sheetId,
  )
  const rank: Record<string, number> = { epic: 0, feat: 1, task: 2, bug: 3, subtask: 4 }
  const kids = new Map<number, typeof rows>()
  for (const r of rows) {
    if (r.parent_row_id == null) continue
    const list = kids.get(r.parent_row_id) ?? []
    list.push(r)
    kids.set(r.parent_row_id, list)
  }
  for (const list of kids.values()) {
    list.sort((a, b) => (rank[a.level] ?? 9) - (rank[b.level] ?? 9) || (a.issue_key ?? '').localeCompare(b.issue_key ?? ''))
  }
  const ids = new Set(rows.map((r) => r.id))
  const roots = rows.filter((r) => r.parent_row_id == null || !ids.has(r.parent_row_id))
  roots.sort((a, b) => (rank[a.level] ?? 9) - (rank[b.level] ?? 9) || (a.issue_key ?? '').localeCompare(b.issue_key ?? ''))
  let pos = 0
  const walk = (id: number) => {
    for (const c of kids.get(id) ?? []) {
      pos++
      run('UPDATE row SET position=? WHERE id=?', pos, c.id)
      walk(c.id)
    }
  }
  for (const r of roots) {
    pos++
    run('UPDATE row SET position=? WHERE id=?', pos, r.id)
    walk(r.id)
  }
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

  const epicIssue = await request<Issue>(`/issue/${encodeURIComponent(key)}`, { query: { fields: 'issuelinks' } })
  const stored = storedTreeKeys(epic.sheet_id, epic.id)
  const featKeyList = [...new Set([
    ...linkedOthers(epicIssue).filter((o) => isFeatType(o.typeName, o.key)).map((o) => o.key),
    ...stored.feats,
  ])]
  const featIssues: Issue[] = []
  for (let i = 0; i < featKeyList.length; i += 40) {
    const batch = featKeyList.slice(i, i + 40)
    featIssues.push(...await searchAll(`key in (${batch.join(',')}) ORDER BY key ASC`))
  }
  if (featIssues.some((f) => f.fields?.issuelinks == null)) {
    for (let i = 0; i < featIssues.length; i++) {
      if (featIssues[i]!.fields?.issuelinks != null) continue
      featIssues[i] = await request<Issue>(`/issue/${encodeURIComponent(featIssues[i]!.key)}`, { query: { fields: FIELDS } })
    }
  }
  const taskToFeat = new Map<string, string>()
  for (const feat of featIssues) {
    for (const other of linkedOthers(feat)) {
      if (!taskToFeat.has(other.key)) taskToFeat.set(other.key, feat.key)
    }
  }

  const linked = await searchAll(`cf[${EPIC_LINK.slice('customfield_'.length)}] = ${key} ORDER BY key ASC`)
  const have = new Set<string>([...featIssues.map((i) => i.key), ...linked.map((i) => i.key)])
  const extraKeys = new Set<string>()
  for (const other of linkedOthers(epicIssue)) {
    if ((other.typeName === 'Task' || other.typeName === 'Bug') && !have.has(other.key)) extraKeys.add(other.key)
  }
  for (const feat of featIssues) {
    for (const other of linkedOthers(feat)) {
      const child = !other.typeName || other.typeName === 'Task' || other.typeName === 'Bug' || other.typeName === 'Story' || other.typeName === 'Sub-task'
      if (child && !have.has(other.key)) extraKeys.add(other.key)
    }
  }
  for (const taskKey of stored.tasks) if (!have.has(taskKey)) extraKeys.add(taskKey)
  const extras: Issue[] = []
  const extraList = [...extraKeys]
  for (let i = 0; i < extraList.length; i += 40) {
    const batch = extraList.slice(i, i + 40)
    extras.push(...await searchAll(`key in (${batch.join(',')}) ORDER BY key ASC`))
  }

  const byKey = new Map<string, Issue>()
  for (const issue of [...featIssues, ...linked, ...extras]) byKey.set(issue.key, issue)
  const parents = [...byKey.values()].filter((i) => {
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

  const featKeySet = new Set(featIssues.map((f) => f.key))
  const featOf = (issue: Issue): string | null => {
    for (const other of linkedOthers(issue)) {
      if (featKeySet.has(other.key)) return other.key
    }
    const via = taskToFeat.get(issue.key)
    return via && featKeySet.has(via) ? via : null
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
      const linkedParent = level === 'subtask' ? issue.fields?.parent?.key : level === 'feat' ? key : featOf(issue)
      const parentKey = linkedParent || (level === 'task' || level === 'bug' ? key : null)
      let parentId = parentKey ? keyToId.get(parentKey) ?? null : null
      if (!parentId && (level === 'task' || level === 'bug')) parentId = epic.id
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
        run('UPDATE row SET level=?, parent_row_id=? WHERE id=?', level, parentId, existing.id)
        if (level !== 'feat') {
          const bar = get<{ bar_color: string | null }>('SELECT bar_color FROM row WHERE id=?', parentId)?.bar_color ?? null
          if (bar) run('UPDATE row SET bar_color=? WHERE id=?', bar, existing.id)
        }
        if (existing.sync_state === 'synced') {
          run(
            `UPDATE row SET summary=?, description=?, stage=?, status_name=?, status_category=?,
               remote_updated_at=?, updated_at=?
             WHERE id=?`,
            summary, description, stage, statusName, cat,
            Number.isFinite(remoteAt) ? remoteAt : null, now(), existing.id,
          )
          applyJiraDates(existing.id, issue.fields?.duedate ?? null, issue.fields?.resolutiondate ?? null, statusName, jiraStartDay(issue.fields), jiraEtaField(issue.fields))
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
      }
      if (level === 'feat') feats++
      else if (level === 'bug') bugs++
      else if (level === 'task') tasks++
      else subtasks++
      keyToId.set(issue.key, rowId)
    }
    relayout(epic.sheet_id)
    run('UPDATE row SET serial=NULL WHERE sheet_id=?', epic.sheet_id)
    const rows = all<{ id: number }>(
      'SELECT id FROM row WHERE sheet_id=? AND deleted_at IS NULL ORDER BY position, id', epic.sheet_id,
    )
    rows.forEach((r, i) => run('UPDATE row SET serial=? WHERE id=?', i + 1, r.id))
  })
  try { recompute(wb) } catch { /* undated rows stay undated; a schedule miss does not drop the pull */ }
  return { created, updated, feats, tasks, bugs, subtasks }
}

function dayOf(v: unknown): string {
  return (typeof v === 'string' ? v : '').slice(0, 10)
}

/** Jira "Start date", then "Start Date". Empty when neither is set. */
export function jiraStartDay(fields: Issue['fields']): string {
  return dayOf(fields?.customfield_43377) || dayOf(fields?.customfield_15564)
}

/** The custom ETA field, when Jira has one. Due date and resolution are separate. */
export function jiraEtaField(fields: Issue['fields']): string {
  return dayOf(fields?.customfield_32461)
}

/**
 * ETA is the Jira ETA field, then the due date, then the resolution day of a
 * finished issue. Start is only the Jira start field — it is never copied
 * from the ETA. When Jira has no date, a row pinned to an old due date is
 * released so predecessor and duration can schedule it.
 */
export function applyJiraDates(
  rowId: number,
  due: string | null,
  resolved: string | null,
  statusName: string | null,
  startDate?: string | null,
  etaField?: string | null,
) {
  const stage = stageFromStatus(statusName ?? undefined) ?? 'to_start'
  const eta = dayOf(etaField) || dayOf(due) || (stage === 'done' ? dayOf(resolved) : '')
  const startDay = dayOf(startDate)
  if (eta || startDay) {
    const cur = get<{ computed_start: string | null; computed_end: string | null }>(
      'SELECT computed_start, computed_end FROM row WHERE id=?', rowId,
    )
    const nextEnd = eta || cur?.computed_end || null
    const nextStart = startDay || cur?.computed_start || null
    const milestone = nextStart && nextEnd && nextStart === nextEnd ? 1 : 0
    if (eta) {
      run(
        `UPDATE row SET computed_start=?, computed_end=?, schedule_mode='manual', constraint_kind='fixed',
           constraint_date=?, is_milestone=? WHERE id=?`,
        nextStart, nextEnd, eta, milestone, rowId,
      )
    } else {
      run('UPDATE row SET computed_start=?, is_milestone=? WHERE id=?', nextStart, milestone, rowId)
    }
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

/** Start and ETA stay independent. A missing start is not filled in from the ETA. */
function jiraDates(issue: Issue): { start: string | null; end: string | null; mode: string; kind: string; date: string | null; milestone: number } {
  const start = jiraStartDay(issue.fields) || null
  const eta = jiraEtaField(issue.fields)
    || dayOf(issue.fields?.duedate)
    || (stageOf(issue.fields?.status?.name).stage === 'done' ? dayOf(issue.fields?.resolutiondate) : '')
    || null
  if (!eta && !start) return { start: null, end: null, mode: 'auto', kind: 'asap', date: null, milestone: 0 }
  return {
    start,
    end: eta,
    mode: eta ? 'manual' : 'auto',
    kind: eta ? 'fixed' : 'asap',
    date: eta,
    milestone: start && eta && start === eta ? 1 : 0,
  }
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

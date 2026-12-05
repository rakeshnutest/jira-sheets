/**
 * Working mutations for every UI action — rows, cells, labels, links, comments,
 * dependencies, spawn, push, exports. All local SQLite; the Jira write path
 * layers on top later without changing these shapes.
 */
import type { FastifyInstance } from 'fastify'
import { all, get, run, tx, now } from '../db/index.ts'
import { recompute } from '../schedule.ts'
import { candidates, validate, wouldCycle } from '../deps.ts'
import { isDemo } from './demo.ts'
import { deleteLinkComments, deleteStoredComments, jiraReady, pendingPushIds, pullIssues, pushFields, pushRowSoon } from '../jira/live.ts'
import { status } from '../jira/credential.ts'
import { jira, errDetail, request } from '../jira/client.ts'
import { epicCreateForm, nextReleases, searchEpics } from '../jira/epicform.ts'
import { pullEpicTree } from '../jira/epictree.ts'
import { requiredFieldsFor } from '../jira/compile.ts'
import { MAPPING } from '../../../config/jira.mapping.ts'
import { log } from '../log.ts'
import { ensureWorkbook } from '../workbook.ts'

const LEVELS = ['epic', 'feat', 'task', 'subtask'] as const

/**
 * Permitted nesting:
 *   EPIC    → FEAT only
 *   FEAT    → TASK or SUBTASK  (a FEAT never contains another FEAT)
 *   TASK    → SUBTASK
 *   SUBTASK → nothing
 */
const ALLOWED_CHILDREN: Record<string, readonly string[]> = {
  epic: ['feat'],
  feat: ['task', 'subtask'],
  task: ['subtask'],
  subtask: [],
}

function workbookOf(sheetId: number) {
  return get<{ workbook_id: number }>('SELECT workbook_id FROM sheet WHERE id=?', sheetId)?.workbook_id ?? 0
}
/**
 * Mandatory-at-creation fields for a level (§17.7): the mapping's `required`
 * flags, unless the admin's runtime override (app_setting required_fields)
 * replaces that level's list — this varies company to company.
 */
export function requiredFor(level: string): string[] {
  let override: Record<string, string[]> | null = null
  try {
    const raw = get<{ value: string }>("SELECT value FROM app_setting WHERE key='required_fields'")?.value
    if (raw) override = JSON.parse(raw) as Record<string, string[]>
  } catch { /* malformed override = no override */ }
  return requiredFieldsFor(level, MAPPING, override).filter((k) => k !== 'summary')
  // summary is structurally mandatory already (a row cannot exist without one)
}

/** A required field is satisfied by a provided value, or by inheritance from the epic row. */
function missingRequired(level: string, sheetId: number, fields: Record<string, unknown>): string[] {
  const wb = workbookOf(sheetId)
  const epic = get<{ id: number }>("SELECT id FROM row WHERE sheet_id=? AND level='epic' AND deleted_at IS NULL", sheetId)
  return requiredFor(level).filter((key) => {
    const v = fields[key]
    if (v !== undefined && v !== null && v !== '') return false
    const fd = get<{ id: number; config: string }>('SELECT id, config FROM field_def WHERE workbook_id=? AND key=?', wb, key)
    let inherits = false
    try { inherits = !!(fd && (JSON.parse(fd.config) as { inherit?: boolean }).inherit) } catch { /* bad config = no inherit */ }
    if (inherits && fd && epic) {
      const cell = get<{ value: string | null }>('SELECT value FROM cell WHERE row_id=? AND field_id=?', epic.id, fd.id)
      if (cell?.value) return false      // inherited — the epic provides it
    }
    return true
  })
}

/** Write creation-time field values as dirty cells (same storage as PATCH /api/cells). */
function writeFields(rowId: number, sheetId: number, fields: Record<string, unknown>): string[] {
  const unknown: string[] = []
  for (const [key, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue
    const fid = fieldId(workbookOf(sheetId), key)
    if (!fid) { unknown.push(key); continue }
    run(
      `INSERT INTO cell (row_id,field_id,value,dirty,rev,updated_at) VALUES (?,?,?,1,1,?)
       ON CONFLICT(row_id,field_id) DO UPDATE SET value=excluded.value, dirty=1, rev=cell.rev+1, updated_at=excluded.updated_at`,
      rowId, fid, JSON.stringify(typeof v === 'string' ? { value: v } : v), now(),
    )
  }
  return unknown
}

function fieldId(workbookId: number, key: string) {
  return get<{ id: number }>('SELECT id FROM field_def WHERE workbook_id=? AND key=?', workbookId, key)?.id
}

/** Make sure a select column can display this value. Returns the option id. */
const EPIC_COLUMNS: Array<[string, string, string]> = [
  ['epic_name', 'Epic Name', 'text'],
  ['fix_version', 'Fix Version/s', 'text'],
  ['reporter', 'Reporter', 'user'],
  ['primary_component', 'Primary Component', 'text'],
]

function ensureEpicColumns(workbookId: number) {
  for (const [key, label, kind] of EPIC_COLUMNS) {
    if (get('SELECT 1 FROM field_def WHERE workbook_id=? AND key=?', workbookId, key)) continue
    const pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM field_def WHERE workbook_id=?', workbookId)?.m ?? -1) + 1
    run(
      `INSERT INTO field_def (workbook_id,key,label,kind,levels,position,width,hidden,config)
       VALUES (?,?,?,?,?,?,?,0,'{}')`,
      workbookId, key, label, kind, '["epic"]', pos, 160,
    )
  }
}

function ensureSelectOption(workbookId: number, key: string, label: string): string | null {
  const fd = get<{ id: number; config: string }>(
    'SELECT id, config FROM field_def WHERE workbook_id=? AND key=?', workbookId, key,
  )
  if (!fd) return null
  const optId = label.toLowerCase().replace(/\W+/g, '-').replace(/^-|-$/g, '') || 'component'
  let cfg: { options?: Array<{ id: string; label: string }> }
  try { cfg = JSON.parse(fd.config || '{}') } catch { cfg = {} }
  cfg.options = cfg.options ?? []
  if (!cfg.options.some((o) => o.id === optId)) {
    cfg.options.push({ id: optId, label })
    run('UPDATE field_def SET config=? WHERE id=?', JSON.stringify(cfg), fd.id)
  }
  return optId
}
/** Serials are a dense rank over position, recomputed after any structural change (§5.7). */
function renumber(sheetId: number) {
  run('UPDATE row SET serial=NULL WHERE sheet_id=?', sheetId)
  const rows = all<{ id: number }>(
    'SELECT id FROM row WHERE sheet_id=? AND deleted_at IS NULL ORDER BY position, id', sheetId,
  )
  rows.forEach((r, i) => run('UPDATE row SET serial=? WHERE id=?', i + 1, r.id))
}
function reschedule(sheetId: number) {
  try { return recompute(workbookOf(sheetId)) } catch (e) { log.warn('recompute failed', { e: String(e) }); return null }
}

export function registerMutate(app: FastifyInstance) {
  /* ---------------- dependencies (§5.7) ---------------- */

  app.get<{ Params: { id: string } }>('/api/rows/:id/predecessor-candidates', async (req, reply) => {
    const res = candidates(Number(req.params.id))
    if (!res.ok) return reply.code(404).send({ error: { code: res.reason, message: 'Row not found' } })
    return res
  })

  app.post<{ Body: { succRowId: number; predRowId: number; type?: string; lag?: number } }>(
    '/api/dependencies',
    async (req, reply) => {
      const { succRowId, predRowId } = req.body ?? {}
      const type = (req.body?.type ?? 'FS').toUpperCase()
      const lag = Number(req.body?.lag ?? 0)
      if (!succRowId || !predRowId) {
        return reply.code(400).send({ error: { code: 'missing', message: 'succRowId and predRowId are required' } })
      }
      if (!['FS', 'SS', 'FF', 'SF'].includes(type)) {
        return reply.code(400).send({ error: { code: 'bad_type', message: 'type must be FS, SS, FF or SF' } })
      }
      // Scope is enforced here, not in the picker.
      const v = validate(succRowId, predRowId)
      if (!v.ok) return reply.code(409).send({ error: { code: v.code, message: v.message } })

      const loop = wouldCycle(succRowId, predRowId)
      if (loop) {
        const names = loop.map((id) => {
          const r = get<{ serial: number | null; issue_key: string | null; summary: string }>(
            'SELECT serial, issue_key, summary FROM row WHERE id=?', id,
          )
          return r?.issue_key ?? `#${r?.serial ?? id}`
        })
        return reply.code(409).send({
          error: { code: 'cycle', message: `That would create a dependency cycle: ${names.join(' → ')}. No dates were changed.` },
        })
      }

      const succ = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', succRowId)!
      const pred = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', predRowId)!
      const crossSheet = succ.sheet_id !== pred.sheet_id ? 1 : 0
      tx(() => {
        run(
          `INSERT INTO row_dependency (succ_row_id,pred_row_id,dep_type,lag,lag_unit,cross_sheet,created_at)
           VALUES (?,?,?,?,'d',?,?)
           ON CONFLICT(succ_row_id,pred_row_id,dep_type) DO UPDATE SET lag=excluded.lag`,
          succRowId, predRowId, type, lag, crossSheet, now(),
        )
        run(
          'INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
          'dependency.add', 'row', String(succRowId), JSON.stringify({ predRowId, type, lag }), now(),
        )
        run("UPDATE row SET sync_state='local', updated_at=? WHERE id=? AND issue_key IS NOT NULL", now(), succRowId)
      })
      const res = reschedule(succ.sheet_id)
      pushRowSoon(succRowId)
      return { ok: true, crossSheet: !!crossSheet, scheduled: res?.updated ?? 0, cycles: res?.cycles ?? [] }
    },
  )

  app.delete<{ Params: { id: string } }>('/api/dependencies/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const d = get<{ succ_row_id: number }>('SELECT succ_row_id FROM row_dependency WHERE id=?', id)
    if (!d) return reply.code(404).send({ error: { code: 'not_found', message: 'No such dependency' } })
    const sheet = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', d.succ_row_id)!
    run('DELETE FROM row_dependency WHERE id=?', id)
    run(
      'INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
      'dependency.remove', 'row', String(d.succ_row_id), JSON.stringify({ id }), now(),
    )
    run("UPDATE row SET sync_state='local', updated_at=? WHERE id=? AND issue_key IS NOT NULL", now(), d.succ_row_id)
    const res = reschedule(sheet.sheet_id)
    pushRowSoon(d.succ_row_id)
    return { ok: true, scheduled: res?.updated ?? 0 }
  })

  /* ---------------- rows ---------------- */

  app.post<{ Body: { sheetId: number; level: string; parentRowId?: number | null; summary?: string; description?: string; issueKey?: string; duration?: number | null; durationUnit?: string; afterRowId?: number; fields?: Record<string, unknown> } }>(
    '/api/rows',
    async (req, reply) => {
      const { sheetId, level } = req.body ?? {}
      if (!sheetId || !LEVELS.includes(level as never)) {
        return reply.code(400).send({ error: { code: 'bad_request', message: `level must be one of ${LEVELS.join(', ')}` } })
      }
      const parentRowId = req.body?.parentRowId ?? null
      if (level !== 'epic') {
        if (!parentRowId) {
          return reply.code(400).send({ error: { code: 'missing_parent', message: `A ${level} needs a parent row` } })
        }
        const p = get<{ level: string }>('SELECT level FROM row WHERE id=?', parentRowId)
        if (!p) return reply.code(404).send({ error: { code: 'not_found', message: 'Parent row not found' } })
        const allowed = ALLOWED_CHILDREN[p.level] ?? []
        if (!allowed.includes(level)) {
          return reply.code(409).send({
            error: {
              code: 'bad_nesting',
              message: allowed.length
                ? `${/^[AEIOU]/.test(p.level.toUpperCase()) ? 'An' : 'A'} ${p.level.toUpperCase()} can contain ${allowed.map((x) => x.toUpperCase()).join(' or ')} — not ${/^[AEIOU]/.test(level.toUpperCase()) ? 'an' : 'a'} ${level.toUpperCase()}.`
                : `${/^[AEIOU]/.test(p.level.toUpperCase()) ? 'An' : 'A'} ${p.level.toUpperCase()} cannot contain anything.`,
            },
          })
        }
      }
      // Mandatory fields (company-specific, §17.7): refuse the save while any
      // required field for this level is empty and not inheritable.
      const provided = { ...(req.body?.fields ?? {}) }
      if (level === 'epic') {
        const wbId = workbookOf(sheetId)
        ensureEpicColumns(wbId)
        const compName = get<{ component_name: string | null }>(
          'SELECT component_name FROM sheet WHERE id=?', sheetId,
        )?.component_name
        if (compName && (provided.component === undefined || provided.component === null || provided.component === '')) {
          const optId = ensureSelectOption(wbId, 'component', compName)
          if (optId) provided.component = { id: optId, value: compName }
        }
        const pri = provided.priority
        if (pri && typeof pri === 'object' && pri !== null && 'value' in pri && typeof (pri as { value?: string }).value === 'string') {
          ensureSelectOption(wbId, 'priority', (pri as { value: string }).value)
        }
      }
      const missing = missingRequired(level, sheetId, provided)
      if (missing.length) {
        return reply.code(400).send({
          error: {
            code: 'missing_required',
            message: `Required before a ${level.toUpperCase()} can be saved: ${missing.join(', ')}. Pass them in "fields" (see GET /api/required-fields).`,
            missing,
          },
        })
      }
      const durUnit = req.body?.durationUnit ?? 'd'
      if (!['d', 'ed', 'h'].includes(durUnit)) {
        return reply.code(400).send({ error: { code: 'bad_unit', message: 'durationUnit must be d, ed or h' } })
      }
      const unknownKeys = Object.keys(provided).filter((k) => !fieldId(workbookOf(sheetId), k))
      if (unknownKeys.length) {
        return reply.code(400).send({ error: { code: 'no_field', message: `No such column(s): ${unknownKeys.join(', ')}`, unknown: unknownKeys } })
      }
      // Fractional index: insert after a sibling without renumbering anything.
      const siblings = all<{ id: number; position: number }>(
        'SELECT id, position FROM row WHERE sheet_id=? AND parent_row_id IS ? AND deleted_at IS NULL ORDER BY position',
        sheetId, parentRowId,
      )
      const afterId = req.body?.afterRowId ?? siblings.at(-1)?.id
      const afterPos = afterId ? (get<{ position: number }>('SELECT position FROM row WHERE id=?', afterId)?.position ?? 0) : 0
      const nextPos = all<{ position: number }>(
        'SELECT position FROM row WHERE sheet_id=? AND position > ? AND deleted_at IS NULL ORDER BY position LIMIT 1',
        sheetId, afterPos,
      )[0]?.position
      const position = nextPos != null ? (afterPos + nextPos) / 2 : afterPos + 1

      // A new FEAT takes the next unused palette slot in its epic, so FEATs in
      // one epic never collide in the Gantt. Everything below a FEAT inherits it.
      let barColor: string | null = null
      if (level === 'feat') {
        const used = new Set(all<{ bar_color: string | null }>(
          "SELECT DISTINCT bar_color FROM row WHERE sheet_id=? AND level='feat' AND deleted_at IS NULL", sheetId,
        ).map((r) => r.bar_color).filter(Boolean) as string[])
        const palette = Array.from({ length: 8 }, (_, i) => `feat-${i + 1}`)
        barColor = palette.find((c) => !used.has(c)) ?? palette[used.size % palette.length]!
      } else if (parentRowId) {
        barColor = get<{ bar_color: string | null }>('SELECT bar_color FROM row WHERE id=?', parentRowId)?.bar_color ?? null
      }
      let id = 0
      tx(() => {
        const derivedLevel = level === 'epic' || level === 'feat'
        const duration = derivedLevel ? null : (req.body?.duration ?? 5)
        // A row created with a duration but no predecessor would otherwise land
        // in the undated tray, which is unhelpful for something the user is
        // actively scheduling. Anchor it to its parent's start, else today —
        // visible immediately, and overridable.
        let anchor: string | null = null
        if (duration != null) {
          const pStart = parentRowId
            ? get<{ computed_start: string | null }>('SELECT computed_start FROM row WHERE id=?', parentRowId)?.computed_start
            : null
          anchor = pStart ?? new Date().toISOString().slice(0, 10)
        }
        const issueKey = (req.body?.issueKey ?? '').trim() || null
        run(
          `INSERT INTO row (sheet_id,level,parent_row_id,position,summary,description,issue_key,stage,status_name,
             status_category,duration,duration_unit,schedule_mode,constraint_kind,constraint_date,
             computed_start,bar_color,sync_state,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,'to_start','to start','new',?,?,'auto',?,?,?,?,?,?,?)`,
          sheetId, level, parentRowId, position,
          (req.body?.summary ?? '').trim() || `New ${level}`,
          (req.body?.description ?? '').trim() || null,
          issueKey,
          // EPIC and FEAT spans are derived from their children, so they carry
          // no duration of their own (§7.8 step 5).
          duration,
          durUnit,
          anchor ? 'snet' : 'asap', anchor, anchor,
          barColor, issueKey ? 'synced' : 'local', now(), now(),
        )
        id = get<{ id: number }>('SELECT id FROM row ORDER BY id DESC LIMIT 1')!.id
        writeFields(id, sheetId, provided)
        renumber(sheetId)
      })
      reschedule(sheetId)
      return { ok: true, id }
    },
  )

  app.delete<{ Params: { id: string } }>('/api/rows/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const r = get<{ sheet_id: number; level: string; summary: string }>(
      'SELECT sheet_id, level, summary FROM row WHERE id=?', id,
    )
    if (!r) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
    if (r.level === 'epic') {
      const comp = get<{ component_id: string | null }>('SELECT component_id FROM sheet WHERE id=?', r.sheet_id)
      if (!comp?.component_id) {
        return reply.code(409).send({
          error: { code: 'epic_row', message: 'Delete the sheet instead — an epic row is the sheet itself.' },
        })
      }
    }
    const kids = get<{ n: number }>(
      'SELECT COUNT(*) n FROM row WHERE parent_row_id=? AND deleted_at IS NULL', id,
    )?.n ?? 0
    tx(() => {
      run('UPDATE row SET deleted_at=? WHERE id=? OR parent_row_id=?', now(), id, id)
      run('DELETE FROM row_dependency WHERE succ_row_id=? OR pred_row_id=?', id, id)
      renumber(r.sheet_id)
      run(
        'INSERT INTO audit_log (action,object_type,object_id,before,at) VALUES (?,?,?,?,?)',
        'row.delete', 'row', String(id), JSON.stringify(r), now(),
      )
    })
    reschedule(r.sheet_id)
    return { ok: true, deletedChildren: kids }
  })

  app.post<{ Params: { id: string }; Body: { pinned: boolean } }>('/api/rows/:id/pin', async (req, reply) => {
    const id = Number(req.params.id)
    if (!get('SELECT 1 FROM row WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
    }
    run('UPDATE row SET pinned=?, updated_at=? WHERE id=?', req.body?.pinned ? 1 : 0, now(), id)
    return { ok: true, pinned: !!req.body?.pinned }
  })

  app.post<{ Params: { id: string }; Body: { blocked: boolean } }>('/api/rows/:id/blocked', async (req, reply) => {
    const id = Number(req.params.id)
    if (!get('SELECT 1 FROM row WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
    }
    run('UPDATE row SET blocked=?, updated_at=? WHERE id=?', req.body?.blocked ? 1 : 0, now(), id)
    return { ok: true, blocked: !!req.body?.blocked }
  })

  /* ---------------- cells ---------------- */

  app.patch<{ Body: { rowId: number; key: string; value: unknown } }>('/api/cells', async (req, reply) => {
    const { rowId, key } = req.body ?? {}
    if (!rowId || !key) return reply.code(400).send({ error: { code: 'missing', message: 'rowId and key are required' } })
    const r = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', rowId)
    if (!r) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
    const fid = fieldId(workbookOf(r.sheet_id), key)
    if (!fid) return reply.code(404).send({ error: { code: 'no_field', message: `No column "${key}"` } })
    const v = req.body.value
    // Clearing is a real, pushable value — null, not "" (§6.5).
    const json = v === null || v === undefined || v === '' ? null : JSON.stringify(v)
    run(
      `INSERT INTO cell (row_id,field_id,value,dirty,rev,updated_at) VALUES (?,?,?,1,1,?)
       ON CONFLICT(row_id,field_id) DO UPDATE SET value=excluded.value, dirty=1, rev=cell.rev+1, updated_at=excluded.updated_at`,
      rowId, fid, json, now(),
    )
    run("UPDATE row SET sync_state='local', updated_at=? WHERE id=? AND issue_key IS NOT NULL", now(), rowId)
    pushRowSoon(rowId)
    return { ok: true, cleared: json === null }
  })

  /* ---------------- labels (§7.2) ---------------- */

  app.patch<{ Params: { id: string }; Body: { add?: string[]; remove?: string[] } }>(
    '/api/rows/:id/labels',
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!get('SELECT 1 FROM row WHERE id=?', id)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
      }
      const adhoc = get<{ value: string | null }>("SELECT value FROM app_setting WHERE key='labels_allow_adhoc'")?.value === '1'
      const rejected: string[] = []
      tx(() => {
        for (const raw of req.body?.add ?? []) {
          const name = raw.trim()
          if (!name) continue
          if (/\s/.test(name)) { rejected.push(name); continue }   // Jira rejects whitespace
          const known = get('SELECT 1 FROM label_catalog WHERE name=? AND active=1', name)
          if (!known && !adhoc) { rejected.push(name); continue }  // catalog-only by default (§7.2)
          run('INSERT INTO row_label (row_id,name) VALUES (?,?) ON CONFLICT DO NOTHING', id, name)
        }
        for (const name of req.body?.remove ?? []) {
          run('DELETE FROM row_label WHERE row_id=? AND name=?', id, name.trim())
        }
        run("UPDATE row SET sync_state='local', updated_at=? WHERE id=? AND issue_key IS NOT NULL", now(), id)
      })
      pushRowSoon(id)
      return {
        ok: true,
        labels: all<{ name: string }>('SELECT name FROM row_label WHERE row_id=? ORDER BY name', id).map((x) => x.name),
        rejected,
      }
    },
  )

  /* ---------------- links (§7.4 evidence) ---------------- */

  app.post<{ Params: { id: string }; Body: { type: string; url: string; title?: string } }>(
    '/api/rows/:id/links',
    async (req, reply) => {
      const id = Number(req.params.id)
      const r = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', id)
      if (!r) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
      const url = (req.body?.url ?? '').trim()
      if (!/^https?:\/\/\S+$/.test(url)) {
        return reply.code(400).send({ error: { code: 'bad_url', message: 'Must be an http(s) URL' } })
      }
      const fid = fieldId(workbookOf(r.sheet_id), 'links')
      if (!fid) return reply.code(500).send({ error: { code: 'no_field', message: 'The links column is missing' } })
      const cur = get<{ value: string | null }>('SELECT value FROM cell WHERE row_id=? AND field_id=?', id, fid)
      let list: Array<Record<string, unknown>> = []
      if (cur?.value) { try { const v = JSON.parse(cur.value); if (Array.isArray(v)) list = v } catch { list = [] } }
      if (list.some((l) => l['url'] === url)) {
        return reply.code(409).send({ error: { code: 'duplicate', message: 'That link is already attached' } })
      }
      list.push({ type: req.body?.type ?? 'other', url, title: req.body?.title?.trim() || url })
      run(
        `INSERT INTO cell (row_id,field_id,value,dirty,updated_at) VALUES (?,?,?,1,?)
         ON CONFLICT(row_id,field_id) DO UPDATE SET value=excluded.value, dirty=1, updated_at=excluded.updated_at`,
        id, fid, JSON.stringify(list), now(),
      )
      run("UPDATE row SET sync_state='local', updated_at=? WHERE id=? AND issue_key IS NOT NULL", now(), id)
      pushRowSoon(id)
      return { ok: true, links: list }
    },
  )

  app.delete<{ Params: { id: string }; Body: { url: string } }>('/api/rows/:id/links', async (req, reply) => {
    const id = Number(req.params.id)
    const r = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', id)
    if (!r) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
    const fid = fieldId(workbookOf(r.sheet_id), 'links')
    if (!fid) return reply.code(500).send({ error: { code: 'no_field', message: 'The links column is missing' } })
    const cur = get<{ value: string | null }>('SELECT value FROM cell WHERE row_id=? AND field_id=?', id, fid)
    let current: Array<Record<string, unknown>> = []
    if (cur?.value) { try { const v = JSON.parse(cur.value); if (Array.isArray(v)) current = v } catch { current = [] } }
    const removed = current.find((l) => l['url'] === req.body?.url)
    const list = current.filter((l) => l['url'] !== req.body?.url)
    if (removed) {
      await deleteLinkComments(id, {
        type: typeof removed['type'] === 'string' ? removed['type'] : 'other',
        url: String(removed['url'] ?? ''),
        title: typeof removed['title'] === 'string' ? removed['title'] : undefined,
      })
    }
    run('UPDATE cell SET value=?, dirty=1, updated_at=? WHERE row_id=? AND field_id=?',
      list.length ? JSON.stringify(list) : null, now(), id, fid)
    run("UPDATE row SET sync_state='local', updated_at=? WHERE id=? AND issue_key IS NOT NULL", now(), id)
    pushRowSoon(id)
    return { ok: true, links: list }
  })

  /* ---------------- comments (§7.3) ---------------- */

  app.get<{ Params: { id: string } }>('/api/rows/:id/comments', async (req) => ({
    comments: all(
      `SELECT id, jira_comment_id, author_display, author_name, body, jira_created_at, post_state
         FROM comment WHERE row_id=? ORDER BY COALESCE(jira_created_at, created_at) DESC`,
      Number(req.params.id),
    ),
  }))

  app.post<{ Params: { id: string }; Body: { body: string } }>(
    '/api/rows/:id/comments',
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!get('SELECT 1 FROM row WHERE id=?', id)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
      }
      const body = (req.body?.body ?? '').trim()
      if (!body) return reply.code(400).send({ error: { code: 'empty', message: 'Comment body is required' } })

      // Authorship is not a choice: one service PAT performs every Jira call, so
      // Jira will attribute the comment to that account whatever the app says.
      // Recording anything else here would be a comfortable fiction.
      const cred = status()
      run(
        `INSERT INTO comment (row_id,author_name,author_display,body,jira_created_at,post_state,created_at)
         VALUES (?,?,?,?,?,'pending',?)`,
        id,
        cred.jiraName ?? 'service-account',
        cred.jiraDisplayName ?? cred.jiraName ?? 'Service account (no Jira connected)',
        body, now(), now(),
      )
      run("UPDATE row SET sync_state='local', updated_at=? WHERE id=? AND issue_key IS NOT NULL", now(), id)
      pushRowSoon(id)
      return { ok: true }
    },
  )

  app.delete<{ Params: { id: string } }>('/api/comments/:id', async (req) => {
    const result = await deleteStoredComments('c.id=?', [Number(req.params.id)])
    return { ok: result.failed === 0, ...result }
  })

  /**
   * Reset the standup comment status for a sheet. This does NOT delete any
   * comment — it records "everything before now is already seen", so rows that
   * get a comment afterwards show as updated. Safe to run before every standup.
   */
  app.post<{ Params: { id: string } }>('/api/sheets/:id/comments/clear-status', async (req, reply) => {
    const id = Number(req.params.id)
    if (!get('SELECT 1 FROM sheet WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such sheet' } })
    }
    const kept = get<{ n: number }>(
      'SELECT COUNT(*) n FROM comment c JOIN row r ON r.id=c.row_id WHERE r.sheet_id=?', id,
    )?.n ?? 0
    run('UPDATE sheet SET comments_cleared_at=?, updated_at=? WHERE id=?', now(), now(), id)
    run('INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
      'comments.status.clear', 'sheet', String(id), JSON.stringify({ kept }), now())
    return { ok: true, kept, note: `Status reset. All ${kept} comment${kept === 1 ? '' : 's'} are kept.` }
  })

  /** Reset the status across every sheet at once — the whole-standup button. */
  app.post('/api/comments/clear-status', async () => {
    const sheets = all<{ id: number }>('SELECT id FROM sheet WHERE archived_at IS NULL')
    const kept = get<{ n: number }>('SELECT COUNT(*) n FROM comment')?.n ?? 0
    tx(() => {
      for (const s of sheets) run('UPDATE sheet SET comments_cleared_at=? WHERE id=?', now(), s.id)
      run('INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
        'comments.status.clear.all', 'workbook', '*', JSON.stringify({ sheets: sheets.length, kept }), now())
    })
    return { ok: true, sheets: sheets.length, kept }
  })

  /** Clear every comment on a row, including the copies already posted to Jira. */
  app.delete<{ Params: { id: string } }>('/api/rows/:id/comments', async (req, reply) => {
    const id = Number(req.params.id)
    if (!get('SELECT 1 FROM row WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
    }
    const result = await deleteStoredComments('c.row_id=?', [id])
    run('INSERT INTO audit_log (action,object_type,object_id,before,at) VALUES (?,?,?,?,?)',
      'comments.clear', 'row', String(id), JSON.stringify(result), now())
    return {
      ok: result.failed === 0, ...result,
      note: result.failed
        ? `${result.removed} removed. ${result.failed} could not be deleted in Jira and are still here.`
        : `${result.removed} removed in Chia and in Jira.`,
    }
  })

  /** Clear every comment across a whole sheet. */
  app.delete<{ Params: { id: string } }>('/api/sheets/:id/comments', async (req, reply) => {
    const id = Number(req.params.id)
    if (!get('SELECT 1 FROM sheet WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such sheet' } })
    }
    const result = await deleteStoredComments('r.sheet_id=?', [id])
    run('INSERT INTO audit_log (action,object_type,object_id,before,at) VALUES (?,?,?,?,?)',
      'comments.clear.sheet', 'sheet', String(id), JSON.stringify(result), now())
    return { ok: result.failed === 0, ...result }
  })

  /* ---------------- spawn: actually create the rows (§7.6) ---------------- */

  app.post<{ Params: { id: string }; Body: { templates: Array<{ id: string; summary: string; description?: string; owner?: string; stage?: string; committed?: boolean }> } }>(
    '/api/rows/:id/spawn',
    async (req, reply) => {
      const srcId = Number(req.params.id)
      const src = get<{ id: number; sheet_id: number; level: string; parent_row_id: number | null; issue_key: string | null; summary: string; bar_color: string | null; position: number }>(
        'SELECT id, sheet_id, level, parent_row_id, issue_key, summary, bar_color, position FROM row WHERE id=?', srcId,
      )
      if (!src) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
      const created: Array<{ template: string; rowId: number; key: string }> = []
      const skipped: Array<{ template: string; reason: string }> = []
      const srcKey = src.issue_key ?? `LOCAL-${src.id}`

      for (const t of req.body?.templates ?? []) {
        // The ledger is the duplicate guard — UNIQUE(source_issue_id, template_id).
        const existing = get<{ status: string; created_issue_key: string | null }>(
          'SELECT status, created_issue_key FROM spawn_record WHERE source_issue_id=? AND template_id=?', srcKey, t.id,
        )
        if (existing && existing.status === 'done') {
          skipped.push({ template: t.id, reason: `already created as ${existing.created_issue_key ?? 'a follow-up'}` })
          continue
        }
        let newId = 0
        const fakeKey = `PROJ-${900 + Math.floor(src.id * 7 + (t.id === 'testing' ? 1 : 2))}`
        tx(() => {
          const pos = src.position + (t.id === 'testing' ? 0.1 : 0.2)
          run(
            `INSERT INTO row (sheet_id,level,parent_row_id,position,summary,description,issue_key,stage,
               status_name,status_category,duration,duration_unit,schedule_mode,constraint_kind,
               committed,committed_at,spawned_from_row_id,spawn_template_id,bar_color,sync_state,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,'d','auto','asap',?,?,?,?,?,'local',?,?)`,
            src.sheet_id, 'task', src.parent_row_id, pos, t.summary, t.description ?? null, fakeKey,
            t.stage ?? (t.id === 'testing' ? 'testing_pending' : 'to_start'),
            (t.stage ?? 'to_start').replace(/_/g, ' '),
            t.stage === 'testing_done' ? 'done' : t.stage === 'to_start' ? 'new' : 'indeterminate',
            t.id === 'testing' ? 6 : 10,
            t.committed === false ? null : 1, t.committed === false ? null : now(),
            src.id, t.id, src.bar_color, now(), now(),
          )
          newId = get<{ id: number }>('SELECT id FROM row ORDER BY id DESC LIMIT 1')!.id
          // owner
          const fid = fieldId(workbookOf(src.sheet_id), 'owner')
          if (fid && t.owner) {
            const u = get<{ username: string; display_name: string }>(
              'SELECT username, display_name FROM app_user WHERE display_name=? OR username=?', t.owner, t.owner,
            )
            if (u) {
              run('INSERT INTO cell (row_id,field_id,value,dirty,updated_at) VALUES (?,?,?,1,?)',
                newId, fid, JSON.stringify({ name: u.username, displayName: u.display_name }), now())
            }
          }
          for (const l of [t.id, 'spawned']) {
            run('INSERT INTO row_label (row_id,name) VALUES (?,?) ON CONFLICT DO NOTHING', newId, l)
          }
          if (t.committed !== false) {
            run('INSERT INTO row_label (row_id,name) VALUES (?,?) ON CONFLICT DO NOTHING', newId, 'committed')
            run('INSERT INTO commit_log (row_id,op,at) VALUES (?,?,?)', newId, 'commit', now())
          }
          // depend on the source so the Gantt shows the hand-off
          run(
            `INSERT INTO row_dependency (succ_row_id,pred_row_id,dep_type,lag,lag_unit,cross_sheet,created_at)
             VALUES (?,?,'FS',?, 'd',0,?) ON CONFLICT DO NOTHING`,
            newId, srcId, t.id === 'testing' ? 2 : 0, now(),
          )
          run(
            `INSERT INTO spawn_record (source_row_id,source_issue_id,template_id,created_row_id,
               created_issue_key,status,trigger_source,created_at)
             VALUES (?,?,?,?,?,'done','local_transition',?)
             ON CONFLICT(source_issue_id,template_id) DO UPDATE SET
               status='done', created_row_id=excluded.created_row_id, created_issue_key=excluded.created_issue_key`,
            srcId, srcKey, t.id, newId, fakeKey, now(),
          )
          renumber(src.sheet_id)
        })
        created.push({ template: t.id, rowId: newId, key: fakeKey })
      }
      const res = reschedule(src.sheet_id)
      return { ok: true, created, skipped, scheduled: res?.updated ?? 0 }
    },
  )

  app.post<{ Params: { id: string }; Body: { templates: string[] } }>(
    '/api/rows/:id/spawn-skip',
    async (req) => {
      const srcId = Number(req.params.id)
      const src = get<{ issue_key: string | null }>('SELECT issue_key FROM row WHERE id=?', srcId)
      const srcKey = src?.issue_key ?? `LOCAL-${srcId}`
      for (const t of req.body?.templates ?? []) {
        run(
          `INSERT INTO spawn_record (source_row_id,source_issue_id,template_id,status,skip_reason,trigger_source,created_at)
           VALUES (?,?,?,'skipped','user_declined','local_transition',?)
           ON CONFLICT(source_issue_id,template_id) DO UPDATE SET status='skipped', skip_reason='user_declined'`,
          srcId, srcKey, t, now(),
        )
      }
      return { ok: true }
    },
  )

  /* ---------------- Kanban executive story (§8.4) ---------------- */

  const MAX_STORY = 4

  const storyScope = (raw?: string) => (raw ?? '').trim().slice(0, 400)
  const restackStory = (scope: string) => {
    all<{ id: number }>('SELECT id FROM exec_story WHERE scope=? ORDER BY position, id', scope)
      .forEach((h, i) => run('UPDATE exec_story SET position=? WHERE id=?', i, h.id))
  }

  const storyCap = (scope: string): number | null =>
    scope.startsWith('relitem:') ? null : scope.startsWith('relboard:') ? 24 : MAX_STORY

  app.get<{ Querystring: { scope?: string } }>('/api/story', async (req) => {
    const scope = storyScope(req.query.scope)
    return {
      max: storyCap(scope),
      scope,
      items: all('SELECT id, text, position FROM exec_story WHERE scope=? ORDER BY position, id', scope),
    }
  })

  app.post<{ Body: { text: string; scope?: string } }>('/api/story', async (req, reply) => {
    const text = (req.body?.text ?? '').trim()
    if (!text) return reply.code(400).send({ error: { code: 'empty', message: 'Write the line first' } })
    const scope = storyScope(req.body?.scope)
    const cap = storyCap(scope)
    const n = get<{ n: number }>('SELECT COUNT(*) n FROM exec_story WHERE scope=?', scope)?.n ?? 0
    if (cap != null && n >= cap) {
      return reply.code(409).send({
        error: { code: 'full', message: `The story holds ${cap} lines. An executive summary that grows stops being one.` },
      })
    }
    run('INSERT INTO exec_story (text, position, scope, created_at) VALUES (?,?,?,?)', text.slice(0, 300), n, scope, now())
    return { ok: true, slot: n + 1, of: cap, scope }
  })

  app.patch<{ Params: { id: string }; Body: { text: string } }>('/api/story/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const row = get<{ scope: string }>('SELECT scope FROM exec_story WHERE id=?', id)
    if (!row) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such line' } })
    }
    const text = (req.body?.text ?? '').trim()
    if (!text) { run('DELETE FROM exec_story WHERE id=?', id) }   // emptied = removed
    else run('UPDATE exec_story SET text=? WHERE id=?', text.slice(0, 300), id)
    restackStory(row.scope)
    return { ok: true, removed: !text }
  })

  app.delete<{ Params: { id: string } }>('/api/story/:id', async (req) => {
    const id = Number(req.params.id)
    const row = get<{ scope: string }>('SELECT scope FROM exec_story WHERE id=?', id)
    run('DELETE FROM exec_story WHERE id=?', id)
    if (row?.scope.startsWith('relboard:')) run('DELETE FROM exec_story WHERE scope=?', `relitem:${id}`)
    if (row) restackStory(row.scope)
    return { ok: true }
  })

  /* ---------------- sheets ---------------- */

  app.post<{ Params: { id: string } }>('/api/rows/:id/pull-tree', async (req, reply) => {
    if (isDemo() || !jiraReady()) {
      return reply.code(503).send({ error: { code: 'not_configured', message: 'Connect Jira to pull an epic’s FEATs and tasks.' } })
    }
    try {
      return await pullEpicTree(Number(req.params.id))
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode
      if (code === 404 || code === 409) {
        return reply.code(code).send({ error: { code: code === 404 ? 'not_found' : 'no_key', message: (e as Error).message } })
      }
      return reply.code(502).send({ error: { code: 'jira_error', message: errDetail(e) } })
    }
  })

  let statusCache: { at: number; byType: Record<string, string[]> } | null = null
  async function jiraStatusesByType(): Promise<Record<string, string[]>> {
    if (statusCache && Date.now() - statusCache.at < 10 * 60_000) return statusCache.byType
    const workbookProject = get<{ jira_project_key: string }>(
      'SELECT jira_project_key FROM workbook ORDER BY position, id LIMIT 1',
    )?.jira_project_key || 'ENG'
    const byType: Record<string, string[]> = {}
    for (const key of [...new Set([workbookProject, 'FEAT'])]) {
      const types = await request<Array<{ name?: string; statuses?: Array<{ name?: string }> }>>(`/project/${encodeURIComponent(key)}/statuses`)
      for (const t of types) {
        if (!t.name) continue
        byType[`${key}:${t.name}`] = (t.statuses ?? []).map((s) => s.name).filter((n): n is string => !!n)
      }
    }
    statusCache = { at: Date.now(), byType }
    return byType
  }

  app.get<{ Querystring: { type?: string; project?: string } }>('/api/jira/statuses', async (req, reply) => {
    if (!status().configured) {
      return reply.code(503).send({ error: { code: 'not_configured', message: 'Connect Jira to load statuses.' } })
    }
    const type = (req.query.type ?? 'Task').trim() || 'Task'
    const project = (req.query.project ?? 'ENG').trim() || 'ENG'
    try {
      const byType = await jiraStatusesByType()
      return { project, type, statuses: byType[`${project}:${type}`] ?? [] }
    } catch (e) {
      return reply.code(502).send({ error: { code: 'jira_error', message: errDetail(e) } })
    }
  })

  app.get<{ Querystring: { q?: string } }>('/api/jira/users', async (req, reply) => {
    if (!status().configured) {
      return reply.code(503).send({ error: { code: 'not_configured', message: 'Connect Jira to load owners.' } })
    }
    const project = get<{ jira_project_key: string }>(
      'SELECT jira_project_key FROM workbook ORDER BY position, id LIMIT 1',
    )?.jira_project_key
    const q = (req.query.q ?? '').trim()
    try {
      const page = await request<Array<{ name?: string; displayName?: string; active?: boolean }>>('/user/assignable/search', {
        query: { project: project ?? '', username: q, maxResults: q ? 100 : 200 },
      })
      const users = (page ?? [])
        .filter((u) => u.name && u.active !== false)
        .map((u) => ({ name: u.name as string, displayName: u.displayName || u.name as string }))
      return { users }
    } catch (e) {
      return reply.code(502).send({ error: { code: 'jira_error', message: errDetail(e) } })
    }
  })

  app.get<{ Querystring: { project?: string } }>('/api/jira/releases', async (req, reply) => {
    if (!status().configured) return { releases: [] }
    const project = (req.query.project ?? '').trim() || get<{ jira_project_key: string }>(
      'SELECT jira_project_key FROM workbook ORDER BY position, id LIMIT 1',
    )?.jira_project_key
    if (!project) return { releases: [] }
    try {
      return { releases: await nextReleases(project, 4) }
    } catch (e) {
      return reply.code(502).send({ error: { code: 'jira_error', message: errDetail(e) } })
    }
  })

  app.get<{ Querystring: { component?: string } }>('/api/jira/epic-form', async (req, reply) => {
    if (!status().configured) {
      return reply.code(503).send({ error: { code: 'not_configured', message: 'Connect Jira to load the epic fields.' } })
    }
    const project = get<{ jira_project_key: string }>(
      'SELECT jira_project_key FROM workbook ORDER BY position, id LIMIT 1',
    )?.jira_project_key
    if (!project) {
      return reply.code(409).send({ error: { code: 'no_project', message: 'Set a Jira project key first.' } })
    }
    try {
      return await epicCreateForm(project, req.query.component?.trim() || null, status().jiraName)
    } catch (e) {
      return reply.code(502).send({ error: { code: 'jira_error', message: errDetail(e) } })
    }
  })

  app.get<{ Querystring: { component?: string; q?: string } }>('/api/jira/epics', async (req, reply) => {
    if (!status().configured) {
      return reply.code(503).send({ error: { code: 'not_configured', message: 'Connect Jira to pull epics.' } })
    }
    const project = get<{ jira_project_key: string }>(
      'SELECT jira_project_key FROM workbook ORDER BY position, id LIMIT 1',
    )?.jira_project_key
    if (!project) {
      return reply.code(409).send({ error: { code: 'no_project', message: 'Set a Jira project key first.' } })
    }
    try {
      const epics = await searchEpics(project, req.query.component?.trim() || null, req.query.q ?? '')
      return { epics }
    } catch (e) {
      return reply.code(502).send({ error: { code: 'jira_error', message: errDetail(e) } })
    }
  })

  app.get('/api/jira/components', async (_req, reply) => {
    if (!status().configured) {
      return reply.code(503).send({ error: { code: 'not_configured', message: 'Connect Jira to load the component list.' } })
    }
    const project = get<{ jira_project_key: string }>(
      'SELECT jira_project_key FROM workbook ORDER BY position, id LIMIT 1',
    )?.jira_project_key
    if (!project) {
      return reply.code(409).send({ error: { code: 'no_project', message: 'Set a Jira project key before loading components.' } })
    }
    try {
      const list = await jira.components(project)
      const have = new Set(all<{ component_id: string }>(
        'SELECT component_id FROM sheet WHERE component_id IS NOT NULL',
      ).map((s) => s.component_id))
      return {
        projectKey: project,
        components: list.map((c) => ({
          id: String(c.id),
          name: c.name,
          description: c.description ?? null,
          added: have.has(String(c.id)),
        })),
      }
    } catch (e) {
      return reply.code(502).send({ error: { code: 'jira_error', message: errDetail(e) } })
    }
  })

  app.post<{ Body: { name?: string; epicKey?: string; fields?: Record<string, unknown>; component?: { id?: string; name?: string } } }>('/api/sheets', async (req, reply) => {
    const wb = { id: ensureWorkbook() }
    const comp = req.body?.component
    if (comp?.id && comp.name?.trim()) {
      const cid = String(comp.id)
      const cname = comp.name.trim()
      const existing = get<{ id: number }>(
        'SELECT id FROM sheet WHERE workbook_id=? AND component_id=?', wb.id, cid,
      )
      if (existing) return { ok: true, sheetId: existing.id, existing: true }
      const code = cname.split(/\s+/).map((w) => w[0]).join('').toUpperCase().slice(0, 3) || 'CMP'
      let unique = code
      let n = 1
      while (get('SELECT 1 FROM sheet WHERE workbook_id=? AND short_code=?', wb.id, unique)) unique = code + ++n
      const pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM sheet WHERE workbook_id=?', wb.id)?.m ?? -1) + 1
      const cal = get<{ id: number }>('SELECT id FROM calendar ORDER BY is_default DESC, id LIMIT 1')
      let sheetId = 0
      tx(() => {
        ensureSelectOption(wb.id, 'component', cname)
        run(
          `INSERT INTO sheet (workbook_id,name,short_code,epic_issue_key,position,calendar_id,view_state,component_id,component_name,created_at,updated_at)
           VALUES (?,?,?,NULL,?,?,'{}',?,?,?,?)`,
          wb.id, cname, unique, pos, cal?.id ?? null, cid, cname, now(), now(),
        )
        sheetId = get<{ id: number }>('SELECT id FROM sheet ORDER BY id DESC LIMIT 1')!.id
      })
      return { ok: true, sheetId, component: true }
    }
    const name = (req.body?.name ?? '').trim()
    if (!name) return reply.code(400).send({ error: { code: 'missing_name', message: 'name is required' } })
    // Mandatory EPIC fields (§17.7). component/subcomponent are auto-stamped
    // from connect-time settings, so they count as satisfied when configured.
    const provided = req.body?.fields ?? {}
    const stamped = (k: string) =>
      ['component', 'subcomponent'].includes(k)
      && !!get<{ value: string }>('SELECT value FROM app_setting WHERE key=?', `default_${k}`)?.value
    const missing = requiredFor('epic').filter((k) => {
      const v = provided[k]
      return (v === undefined || v === null || v === '') && !stamped(k)
    })
    if (missing.length) {
      return reply.code(400).send({
        error: {
          code: 'missing_required',
          message: `Required before an EPIC can be saved: ${missing.join(', ')}. Pass them in "fields" (see GET /api/required-fields).`,
          missing,
        },
      })
    }
    const code = name.split(/\s+/).map((w) => w[0]).join('').toUpperCase().slice(0, 3) || 'SH'
    let unique = code
    let n = 1
    while (get('SELECT 1 FROM sheet WHERE workbook_id=? AND short_code=?', wb.id, unique)) unique = code + ++n
    const pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM sheet WHERE workbook_id=?', wb.id)?.m ?? -1) + 1
    const cal = get<{ id: number }>('SELECT id FROM calendar ORDER BY is_default DESC, id LIMIT 1')
    let sheetId = 0
    tx(() => {
      run(
        `INSERT INTO sheet (workbook_id,name,short_code,epic_issue_key,position,calendar_id,view_state,created_at,updated_at)
         VALUES (?,?,?,?,?,?,'{}',?,?)`,
        wb.id, name, unique, req.body?.epicKey?.trim() || null, pos, cal?.id ?? null, now(), now(),
      )
      sheetId = get<{ id: number }>('SELECT id FROM sheet ORDER BY id DESC LIMIT 1')!.id
      run(
        `INSERT INTO row (sheet_id,level,position,serial,summary,issue_key,stage,status_name,status_category,
           duration_unit,schedule_mode,constraint_kind,sync_state,created_at,updated_at)
         VALUES (?,'epic',0,1,?,?,'to_start','to start','new','d','auto','asap',?,?,?)`,
        sheetId, name, req.body?.epicKey?.trim() || null,
        req.body?.epicKey ? 'synced' : 'local', now(), now(),
      )
      // Stamp the configured Component / Sub-component on the epic row; every
      // row beneath inherits it (§5.7) until it sets its own. The option is
      // added to the column's list if it is not there yet, so a value set at
      // connect-time can never be silently unpickable.
      const epicId = get<{ id: number }>('SELECT id FROM row ORDER BY id DESC LIMIT 1')!.id
      for (const [key, settingKey] of [['component', 'default_component'], ['subcomponent', 'default_subcomponent']] as const) {
        const val = get<{ value: string | null }>('SELECT value FROM app_setting WHERE key=?', settingKey)?.value
        if (!val) continue
        const fd = get<{ id: number; config: string }>(
          'SELECT id, config FROM field_def WHERE workbook_id=? AND key=?', wb.id, key,
        )
        if (!fd) continue
        const optId = val.toLowerCase().replace(/\W+/g, '-')
        let cfg: { options?: Array<{ id: string; label: string }> }
        try { cfg = JSON.parse(fd.config || '{}') } catch { cfg = {} }
        cfg.options = cfg.options ?? []
        if (!cfg.options.some((o) => o.id === optId)) {
          cfg.options.push({ id: optId, label: val })
          run('UPDATE field_def SET config=? WHERE id=?', JSON.stringify(cfg), fd.id)
        }
        run('INSERT INTO cell (row_id,field_id,value,dirty,updated_at) VALUES (?,?,?,0,?)',
          epicId, fd.id, JSON.stringify({ id: optId, value: val }), now())
      }
      writeFields(epicId, sheetId, provided)   // explicit creation fields win over stamps
    })
    return { ok: true, sheetId }
  })

  app.delete<{ Params: { id: string } }>('/api/sheets/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const s = get<{ name: string }>('SELECT name FROM sheet WHERE id=?', id)
    if (!s) return reply.code(404).send({ error: { code: 'not_found', message: 'No such sheet' } })
    run('DELETE FROM sheet WHERE id=?', id)
    return { ok: true }
  })

  app.patch<{ Params: { id: string }; Body: { name?: string } }>('/api/sheets/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const name = (req.body?.name ?? '').trim()
    if (!name) return reply.code(400).send({ error: { code: 'missing_name', message: 'name is required' } })
    if (!get('SELECT 1 FROM sheet WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such sheet' } })
    }
    tx(() => {
      run('UPDATE sheet SET name=?, updated_at=? WHERE id=?', name, now(), id)
      run("UPDATE row SET summary=?, updated_at=? WHERE sheet_id=? AND level='epic'", name, now(), id)
    })
    return { ok: true }
  })

  /* ---------------- push ---------------- */

  app.post<{ Body: { rowId?: number; sheetId?: number } }>('/api/push/apply', async (req) => {
    // In demo mode there is no Jira, so this clears the dirty flags and assigns
    // placeholder keys — labelled as simulated everywhere it surfaces, so demo
    // state is never mistaken for something that reached a tracker.
    const demo = isDemo()
    const where = req.body?.rowId
      ? { sql: 'r.id = ?', args: [req.body.rowId] }
      : req.body?.sheetId
        ? { sql: 'r.sheet_id = ?', args: [req.body.sheetId] }
        : { sql: '1=1', args: [] as number[] }
    const rows = all<{ id: number; issue_key: string | null; sheet_id: number }>(
      `SELECT DISTINCT r.id, r.issue_key, r.sheet_id FROM row r
         LEFT JOIN cell c ON c.row_id = r.id
        WHERE ${where.sql} AND r.deleted_at IS NULL AND (c.dirty = 1 OR r.issue_key IS NULL)`,
      ...where.args,
    )
    if (!demo) {
      if (!jiraReady()) {
        return { ok: false, pending: rows.length, note: 'Connect Jira before pushing.' }
      }
      const pending = pendingPushIds(where.sql, where.args)
      if (!pending.length) return { ok: true, live: true, pushed: 0, failed: 0, note: 'Nothing pending to send.' }
      const result = await pushFields(pending)
      return { ok: result.failed === 0, live: true, ...result }
    }
    let created = 0, updated = 0
    tx(() => {
      for (const r of rows) {
        if (!r.issue_key) {
          run("UPDATE row SET issue_key=?, sync_state='synced', updated_at=? WHERE id=?",
            `PROJ-${700 + r.id}`, now(), r.id)
          created++
        } else {
          run("UPDATE row SET sync_state='synced', updated_at=? WHERE id=?", now(), r.id)
          updated++
        }
        run('UPDATE cell SET dirty=0, remote_value=value WHERE row_id=?', r.id)
      }
    })
    return { ok: true, simulated: true, created, updated, total: rows.length }
  })

  /** Pull from Jira. Demo mode has no Jira, and says so rather than pretending. */
  app.post<{ Body: { sheetId?: number } }>('/api/pull/apply', async (req) => {
    if (isDemo()) {
      return {
        ok: true, pulled: 0, demo: true,
        note: 'Demo mode: there is no Jira instance to pull from. When connected, this refreshes stages, dates, comments and labels from Jira — never overwriting your unpushed edits (§10.2).',
      }
    }
    if (!jiraReady()) {
      return { ok: false, pulled: 0, note: 'The Jira pull path lands in M12 (§10.2). Nothing was fetched.' }
    }
    const ids = all<{ id: number }>(
      req.body?.sheetId
        ? 'SELECT id FROM row WHERE sheet_id=? AND issue_key IS NOT NULL AND deleted_at IS NULL'
        : 'SELECT id FROM row WHERE issue_key IS NOT NULL AND deleted_at IS NULL',
      ...(req.body?.sheetId ? [req.body.sheetId] : []),
    ).map((r) => r.id)
    return { ok: true, live: true, ...(await pullIssues(ids)) }
  })
}

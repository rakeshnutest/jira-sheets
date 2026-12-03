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
import { status } from '../jira/credential.ts'
import { log } from '../log.ts'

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
function fieldId(workbookId: number, key: string) {
  return get<{ id: number }>('SELECT id FROM field_def WHERE workbook_id=? AND key=?', workbookId, key)?.id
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
      })
      const res = reschedule(succ.sheet_id)
      return { ok: true, crossSheet: !!crossSheet, scheduled: res?.updated ?? 0, cycles: res?.cycles ?? [] }
    },
  )

  app.delete<{ Params: { id: string } }>('/api/dependencies/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const d = get<{ succ_row_id: number }>('SELECT succ_row_id FROM row_dependency WHERE id=?', id)
    if (!d) return reply.code(404).send({ error: { code: 'not_found', message: 'No such dependency' } })
    const sheet = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', d.succ_row_id)!
    run('DELETE FROM row_dependency WHERE id=?', id)
    const res = reschedule(sheet.sheet_id)
    return { ok: true, scheduled: res?.updated ?? 0 }
  })

  /* ---------------- rows ---------------- */

  app.post<{ Body: { sheetId: number; level: string; parentRowId?: number | null; summary?: string; description?: string; duration?: number | null; afterRowId?: number } }>(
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
        run(
          `INSERT INTO row (sheet_id,level,parent_row_id,position,summary,description,stage,status_name,
             status_category,duration,duration_unit,schedule_mode,constraint_kind,constraint_date,
             computed_start,bar_color,sync_state,created_at,updated_at)
           VALUES (?,?,?,?,?,?,'to_start','to start','new',?,'d','auto',?,?,?,?,'local',?,?)`,
          sheetId, level, parentRowId, position,
          (req.body?.summary ?? '').trim() || `New ${level}`,
          (req.body?.description ?? '').trim() || null,
          // EPIC and FEAT spans are derived from their children, so they carry
          // no duration of their own (§7.8 step 5).
          duration,
          anchor ? 'snet' : 'asap', anchor, anchor,
          barColor, now(), now(),
        )
        id = get<{ id: number }>('SELECT id FROM row ORDER BY id DESC LIMIT 1')!.id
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
      return reply.code(409).send({
        error: { code: 'epic_row', message: 'Delete the sheet instead — an epic row is the sheet itself.' },
      })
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
      })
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
      const fid = fieldId(workbookOf(r.sheet_id), 'links')!
      const cur = get<{ value: string | null }>('SELECT value FROM cell WHERE row_id=? AND field_id=?', id, fid)
      const list = cur?.value ? (JSON.parse(cur.value) as Array<Record<string, unknown>>) : []
      if (list.some((l) => l['url'] === url)) {
        return reply.code(409).send({ error: { code: 'duplicate', message: 'That link is already attached' } })
      }
      list.push({ type: req.body?.type ?? 'other', url, title: req.body?.title?.trim() || url })
      run(
        `INSERT INTO cell (row_id,field_id,value,dirty,updated_at) VALUES (?,?,?,1,?)
         ON CONFLICT(row_id,field_id) DO UPDATE SET value=excluded.value, dirty=1, updated_at=excluded.updated_at`,
        id, fid, JSON.stringify(list), now(),
      )
      return { ok: true, links: list }
    },
  )

  app.delete<{ Params: { id: string }; Body: { url: string } }>('/api/rows/:id/links', async (req, reply) => {
    const id = Number(req.params.id)
    const r = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', id)
    if (!r) return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
    const fid = fieldId(workbookOf(r.sheet_id), 'links')!
    const cur = get<{ value: string | null }>('SELECT value FROM cell WHERE row_id=? AND field_id=?', id, fid)
    const list = (cur?.value ? (JSON.parse(cur.value) as Array<Record<string, unknown>>) : [])
      .filter((l) => l['url'] !== req.body?.url)
    run('UPDATE cell SET value=?, dirty=1, updated_at=? WHERE row_id=? AND field_id=?',
      list.length ? JSON.stringify(list) : null, now(), id, fid)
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
      return { ok: true }
    },
  )

  app.delete<{ Params: { id: string } }>('/api/comments/:id', async (req) => {
    run('DELETE FROM comment WHERE id=?', Number(req.params.id))
    return { ok: true }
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

  /** Clear every comment on a row. Local only — nothing is deleted in Jira. */
  app.delete<{ Params: { id: string } }>('/api/rows/:id/comments', async (req, reply) => {
    const id = Number(req.params.id)
    if (!get('SELECT 1 FROM row WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such row' } })
    }
    const n = get<{ n: number }>('SELECT COUNT(*) n FROM comment WHERE row_id=?', id)?.n ?? 0
    const synced = get<{ n: number }>(
      'SELECT COUNT(*) n FROM comment WHERE row_id=? AND jira_comment_id IS NOT NULL', id,
    )?.n ?? 0
    tx(() => {
      run('DELETE FROM comment WHERE row_id=?', id)
      run('INSERT INTO audit_log (action,object_type,object_id,before,at) VALUES (?,?,?,?,?)',
        'comments.clear', 'row', String(id), JSON.stringify({ removed: n, synced }), now())
    })
    return {
      ok: true, removed: n, syncedRemoved: synced,
      note: synced
        ? `${n} removed locally. ${synced} of them exist in Jira and are untouched there — a refresh will pull them back.`
        : `${n} removed.`,
    }
  })

  /** Clear every comment across a whole sheet. */
  app.delete<{ Params: { id: string } }>('/api/sheets/:id/comments', async (req, reply) => {
    const id = Number(req.params.id)
    if (!get('SELECT 1 FROM sheet WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such sheet' } })
    }
    const n = get<{ n: number }>(
      'SELECT COUNT(*) n FROM comment c JOIN row r ON r.id=c.row_id WHERE r.sheet_id=?', id,
    )?.n ?? 0
    run('DELETE FROM comment WHERE row_id IN (SELECT id FROM row WHERE sheet_id=?)', id)
    run('INSERT INTO audit_log (action,object_type,object_id,before,at) VALUES (?,?,?,?,?)',
      'comments.clear.sheet', 'sheet', String(id), JSON.stringify({ removed: n }), now())
    return { ok: true, removed: n }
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

  app.get('/api/story', async () => ({
    max: MAX_STORY,
    items: all('SELECT id, text, position FROM exec_story ORDER BY position, id'),
  }))

  app.post<{ Body: { text: string } }>('/api/story', async (req, reply) => {
    const text = (req.body?.text ?? '').trim()
    if (!text) return reply.code(400).send({ error: { code: 'empty', message: 'Write the line first' } })
    const n = get<{ n: number }>('SELECT COUNT(*) n FROM exec_story')?.n ?? 0
    if (n >= MAX_STORY) {
      return reply.code(409).send({
        error: { code: 'full', message: `The story holds ${MAX_STORY} lines. An executive summary that grows stops being one.` },
      })
    }
    run('INSERT INTO exec_story (text, position, created_at) VALUES (?,?,?)', text.slice(0, 300), n, now())
    return { ok: true, slot: n + 1, of: MAX_STORY }
  })

  app.patch<{ Params: { id: string }; Body: { text: string } }>('/api/story/:id', async (req, reply) => {
    const id = Number(req.params.id)
    if (!get('SELECT 1 FROM exec_story WHERE id=?', id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such line' } })
    }
    const text = (req.body?.text ?? '').trim()
    if (!text) { run('DELETE FROM exec_story WHERE id=?', id) }   // emptied = removed
    else run('UPDATE exec_story SET text=? WHERE id=?', text.slice(0, 300), id)
    all<{ id: number }>('SELECT id FROM exec_story ORDER BY position, id')
      .forEach((h, i) => run('UPDATE exec_story SET position=? WHERE id=?', i, h.id))
    return { ok: true, removed: !text }
  })

  app.delete<{ Params: { id: string } }>('/api/story/:id', async (req) => {
    run('DELETE FROM exec_story WHERE id=?', Number(req.params.id))
    all<{ id: number }>('SELECT id FROM exec_story ORDER BY position, id')
      .forEach((h, i) => run('UPDATE exec_story SET position=? WHERE id=?', i, h.id))
    return { ok: true }
  })

  /* ---------------- sheets ---------------- */

  app.post<{ Body: { name: string; epicKey?: string } }>('/api/sheets', async (req, reply) => {
    const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
    if (!wb) return reply.code(409).send({ error: { code: 'no_workbook', message: 'No workbook yet' } })
    const name = (req.body?.name ?? '').trim()
    if (!name) return reply.code(400).send({ error: { code: 'missing_name', message: 'name is required' } })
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
        const cfg = JSON.parse(fd.config || '{}') as { options?: Array<{ id: string; label: string }> }
        cfg.options = cfg.options ?? []
        if (!cfg.options.some((o) => o.id === optId)) {
          cfg.options.push({ id: optId, label: val })
          run('UPDATE field_def SET config=? WHERE id=?', JSON.stringify(cfg), fd.id)
        }
        run('INSERT INTO cell (row_id,field_id,value,dirty,updated_at) VALUES (?,?,?,0,?)',
          epicId, fd.id, JSON.stringify({ id: optId, value: val }), now())
      }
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
      return { ok: false, pending: rows.length, note: 'The Jira write path lands in M4. Nothing was sent.' }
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
    void req
    return { ok: false, pulled: 0, note: 'The Jira pull path lands in M12 (§10.2). Nothing was fetched.' }
  })

  /* ---------------- exports (§9) ---------------- */

  app.get<{ Querystring: { sheetId?: string; format?: string; scope?: string } }>(
    '/api/export',
    async (req, reply) => {
      const fmt = (req.query.format ?? 'csv').toLowerCase()
      const scope = req.query.scope === 'workbook' ? 'workbook' : 'sheet'
      const sheetId = Number(req.query.sheetId ?? 0)
      const sheets = scope === 'workbook'
        ? all<{ id: number; name: string; epic_issue_key: string | null }>(
            'SELECT id,name,epic_issue_key FROM sheet ORDER BY position')
        : all<{ id: number; name: string; epic_issue_key: string | null }>(
            'SELECT id,name,epic_issue_key FROM sheet WHERE id=?', sheetId)
      if (!sheets.length) return reply.code(404).send({ error: { code: 'not_found', message: 'No such sheet' } })

      type Out = Record<string, unknown>
      const data: Out[] = []
      for (const sh of sheets) {
        for (const r of all<Record<string, never>>(
          `SELECT r.*, (SELECT GROUP_CONCAT(name, ' ') FROM row_label WHERE row_id=r.id) labels
             FROM row r WHERE r.sheet_id=? AND r.deleted_at IS NULL ORDER BY r.position`, sh.id,
        )) {
          const row = r as unknown as Record<string, unknown>
          const preds = all<{ pred_row_id: number; dep_type: string; lag: number }>(
            'SELECT pred_row_id, dep_type, lag FROM row_dependency WHERE succ_row_id=?', row['id'] as number,
          ).map((d) => {
            const p = get<{ serial: number | null; sheet_id: number }>('SELECT serial, sheet_id FROM row WHERE id=?', d.pred_row_id)
            const code = get<{ short_code: string | null }>('SELECT short_code FROM sheet WHERE id=?', p?.sheet_id ?? 0)?.short_code
            const tok = p?.sheet_id === sh.id ? String(p?.serial) : `${code}!${p?.serial}`
            return tok + (d.dep_type === 'FS' ? '' : d.dep_type) + (d.lag ? `+${d.lag}d` : '')
          }).join(', ')
          const cells = all<{ key: string; value: string | null }>(
            'SELECT f.key, c.value FROM cell c JOIN field_def f ON f.id=c.field_id WHERE c.row_id=?', row['id'] as number,
          )
          const v = (k: string) => {
            const raw = cells.find((c) => c.key === k)?.value
            if (!raw) return ''
            const p = JSON.parse(raw)
            if (Array.isArray(p)) return p.map((x) => x.value ?? x.id ?? x.title ?? '').join('; ')
            return p?.displayName ?? p?.value ?? p ?? ''
          }
          data.push({
            Epic: sh.epic_issue_key ?? sh.name,
            '#': row['serial'] ?? '',
            Level: row['level'],
            Key: row['issue_key'] ?? '',
            Summary: row['summary'],
            Predecessors: preds,
            Duration: row['duration'] ?? '',
            Start: row['computed_start'] ?? '',
            End: row['computed_end'] ?? '',
            Slack: row['total_slack'] ?? '',
            Critical: row['on_critical_path'] ? 'yes' : '',
            Stage: row['stage'] ?? '',
            Blocked: row['blocked'] ? 'yes' : '',
            // tri-state must survive: committed / deferred / empty, never FALSE (§9.1)
            Commit: row['committed'] === 1 ? 'committed' : row['committed'] === 0 ? 'deferred' : '',
            Priority: v('priority'),
            KPI: v('kpi_alignment'),
            Owner: v('owner'),
            Reviewer: v('reviewer'),
            Links: v('links'),
            Labels: (row['labels'] as string | null) ?? '',
          })
        }
      }

      const name = scope === 'workbook' ? 'workbook' : (sheets[0]!.name.replace(/\W+/g, '-').toLowerCase())
      const send = (body: string, type: string, ext: string) =>
        reply.header('content-type', type)
          .header('content-disposition', `attachment; filename="jirasheets-${name}.${ext}"`)
          .send(body)

      if (fmt === 'json') return send(JSON.stringify({ exportedAt: new Date().toISOString(), scope, rows: data }, null, 2), 'application/json', 'json')
      if (fmt === 'md' || fmt === 'markdown') {
        const lines: string[] = []
        let epic = ''
        for (const d of data) {
          if (d['Epic'] !== epic) { epic = String(d['Epic']); lines.push(`\n## ${epic}\n`) }
          const indent = d['Level'] === 'epic' ? '' : d['Level'] === 'feat' ? '' : d['Level'] === 'task' ? '  ' : '    '
          if (d['Level'] === 'epic') continue
          const box = d['Stage'] === 'done' || String(d['Stage']).endsWith('_done') ? 'x' : ' '
          lines.push(`${indent}- [${box}] **${d['Key'] || '—'}** ${d['Summary']}  _(${d['Stage']}${d['Owner'] ? ', ' + d['Owner'] : ''}${d['Start'] ? `, ${d['Start']}→${d['End']}` : ''})_`)
        }
        return send(`# JiraSheets export\n${lines.join('\n')}\n`, 'text/markdown; charset=utf-8', 'md')
      }
      if (fmt === 'html') {
        const cols = Object.keys(data[0] ?? {})
        const esc = (s: unknown) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!))
        const body = `<!doctype html><meta charset="utf-8"><title>JiraSheets export</title>
<style>body{font:13px -apple-system,system-ui,sans-serif;margin:24px}table{border-collapse:collapse}
th,td{border:1px solid #d1d9e0;padding:4px 7px;text-align:left}th{background:#f6f8fa}
tr.epic{font-weight:600;background:#f6f8fa}@media print{@page{size:landscape}}</style>
<h1>JiraSheets export</h1><p>${new Date().toISOString()}</p>
<table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>
${data.map((d) => `<tr${d['Level'] === 'epic' ? ' class="epic"' : ''}>${cols.map((c) => `<td>${esc(d[c])}</td>`).join('')}</tr>`).join('\n')}
</tbody></table>`
        return send(body, 'text/html; charset=utf-8', 'html')
      }
      // CSV / TSV
      const sep = fmt === 'tsv' ? '\t' : ','
      const cols = Object.keys(data[0] ?? {})
      const q = (s: unknown) => {
        const v = String(s ?? '')
        return sep === ',' && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
      }
      const csv = [cols.join(sep), ...data.map((d) => cols.map((c) => q(d[c])).join(sep))].join('\n')
      return send(csv, `text/${fmt === 'tsv' ? 'tab-separated-values' : 'csv'}; charset=utf-8`, fmt === 'tsv' ? 'tsv' : 'csv')
    },
  )
}

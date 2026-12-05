/**
 * The scheduling engine — SPEC §7.8.
 *
 * Deterministic forward pass over the dependency graph, server-side so every
 * client agrees. End = Start + Duration, counted INCLUSIVELY over working days:
 * start Mon + 5d ends Fri, and a 1-day task starts and ends the same day.
 */
import { all, get, run, now, tx, inTransaction } from './db/index.ts'

export type DepType = 'FS' | 'SS' | 'FF' | 'SF'

export type Cal = { workingDays: Set<number>; exceptions: Map<string, boolean> }

const DAY = 86_400_000
export const iso = (d: Date) => d.toISOString().slice(0, 10)
export const parse = (s: string) => new Date(s + 'T00:00:00Z')

export function loadCalendar(calendarId?: number | null): Cal {
  const cal =
    (calendarId ? get<{ id: number; working_days: string }>('SELECT id,working_days FROM calendar WHERE id=?', calendarId) : null) ??
    get<{ id: number; working_days: string }>('SELECT id,working_days FROM calendar ORDER BY is_default DESC, id LIMIT 1')
  let parsedDays: number[] = [1, 2, 3, 4, 5]
  if (cal) { try { parsedDays = JSON.parse(cal.working_days) as number[] } catch { /* keep weekdays */ } }
  const workingDays = new Set<number>(parsedDays)
  const exceptions = new Map<string, boolean>()
  if (cal) {
    for (const e of all<{ date: string; working: number }>(
      'SELECT date,working FROM calendar_exception WHERE calendar_id=?', cal.id,
    )) exceptions.set(e.date, !!e.working)
  }
  return { workingDays, exceptions }
}

export function isWorking(d: Date, cal: Cal): boolean {
  const key = iso(d)
  const ex = cal.exceptions.get(key)
  if (ex !== undefined) return ex              // holiday, or a working weekend
  const dow = d.getUTCDay()                    // 0=Sun … 6=Sat
  return cal.workingDays.has(dow === 0 ? 7 : dow)
}

export function nextWorking(d: Date, cal: Cal): Date {
  const x = new Date(d)
  let guard = 0
  while (!isWorking(x, cal) && guard++ < 400) x.setUTCDate(x.getUTCDate() + 1)
  return x
}

export type DurUnit = 'd' | 'ed' | 'h'

/**
 * Working-day span of a duration. Hours convert against the configurable
 * working-day length (admin "work hours", default 8): a 4h task spans one
 * day, 12h spans two at 8h/day. Dates stay day-granular — hours refine the
 * ESTIMATE, not the calendar.
 */
export function durationDays(n: number, unit: DurUnit, hoursPerDay = 8): number {
  if (unit !== 'h') return n
  return n <= 0 ? 0 : Math.max(1, Math.ceil(n / Math.max(1, hoursPerDay)))
}

export function hoursPerDaySetting(): number {
  const raw = Number(get<{ value: string }>("SELECT value FROM app_setting WHERE key='hours_per_day'")?.value)
  return Number.isFinite(raw) && raw >= 1 && raw <= 24 ? raw : 8
}

/** Inclusive: addWorkingDays(Mon, 5) → Fri. Duration 0 = milestone (same day). */
export function addWorkingDays(start: Date, days: number, cal: Cal, unit: DurUnit = 'd', hoursPerDay = 8): Date {
  if (unit === 'h') return addWorkingDays(start, durationDays(days, 'h', hoursPerDay), cal, 'd')
  if (unit === 'ed') return new Date(start.getTime() + Math.max(0, days - 1) * DAY)
  if (days <= 0) return nextWorking(start, cal)
  const x = nextWorking(start, cal)
  let counted = 1
  let guard = 0
  while (counted < days && guard++ < 2000) {
    x.setUTCDate(x.getUTCDate() + 1)
    if (isWorking(x, cal)) counted++
  }
  return x
}

/** Move back n working days. */
export function subWorkingDays(d: Date, n: number, cal: Cal): Date {
  const x = new Date(d)
  let left = n, guard = 0
  while (left > 0 && guard++ < 2000) {
    x.setUTCDate(x.getUTCDate() - 1)
    if (isWorking(x, cal)) left--
  }
  return x
}

/**
 * Signed working-day distance over the half-open interval (from, to].
 * Used for slack, so "3 days of float" means three *workable* days.
 */
export function wdDiff(from: Date, to: Date, cal: Cal): number {
  if (from.getTime() === to.getTime()) return 0
  const fwd = to > from
  const a = new Date(fwd ? from : to)
  const b = fwd ? to : from
  let n = 0, guard = 0
  while (a < b && guard++ < 4000) {
    a.setUTCDate(a.getUTCDate() + 1)
    if (isWorking(a, cal)) n++
  }
  return fwd ? n : -n
}

/**
 * Working days in [start, end] inclusive — the inverse of addWorkingDays, so
 * typing an end date yields the duration that reproduces it.
 */
export function workingDaysInclusive(start: Date, end: Date, cal: Cal, unit: 'd' | 'ed' = 'd'): number {
  if (end < start) return 0
  if (unit === 'ed') return Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1
  const a = new Date(start)
  let n = 0, guard = 0
  while (a <= end && guard++ < 4000) {
    if (isWorking(a, cal)) n++
    a.setUTCDate(a.getUTCDate() + 1)
  }
  return n
}

/** Shift by a lag, in working or elapsed days. Negative = lead. */
function shift(d: Date, lag: number, cal: Cal, unit: 'd' | 'ed'): Date {
  if (!lag) return new Date(d)
  if (unit === 'ed') return new Date(d.getTime() + lag * DAY)
  const x = new Date(d)
  const step = lag > 0 ? 1 : -1
  let left = Math.abs(lag)
  let guard = 0
  while (left > 0 && guard++ < 2000) {
    x.setUTCDate(x.getUTCDate() + step)
    if (isWorking(x, cal)) left--
  }
  return x
}

type SchedRow = {
  id: number
  sheet_id: number
  level: string
  parent_row_id: number | null
  schedule_mode: string
  duration: number | null
  duration_unit: string
  constraint_kind: string
  constraint_date: string | null
  computed_start: string | null
  computed_end: string | null
  is_milestone: number
}

type Dep = { succ_row_id: number; pred_row_id: number; dep_type: DepType; lag: number; lag_unit: string }

/** The date successors wait on. A pinned or predecessor-calculated ETA wins over the End column. */
export function rowEta(r: { constraint_kind: string; constraint_date: string | null; computed_end: string | null }): string | null {
  if (r.constraint_date && (r.constraint_kind === 'fixed' || r.constraint_kind === 'eta')) return r.constraint_date
  return r.computed_end
}

export type ScheduleResult = {
  updated: number
  cycles: number[][]
  errors: Array<{ rowId: number; error: string }>
  criticalPath: number[]
}

/**
 * Recompute the whole workbook graph. The graph is workbook-wide (and
 * cross-workbook where such a dependency exists) because a per-sheet graph
 * cannot express "Billing v2 can't start until Unified Auth ships" (§5.7).
 */
export function recompute(workbookId: number, opts: { anchor?: string } = {}): ScheduleResult {
  // One user's date edit and another's must not interleave the write.
  if (!inTransaction()) return tx(() => recompute(workbookId, opts))
  const rows = all<SchedRow>(
    `SELECT r.id, r.sheet_id, r.level, r.parent_row_id, r.schedule_mode, r.duration, r.duration_unit,
            r.constraint_kind, r.constraint_date, r.computed_start, r.computed_end, r.is_milestone
       FROM row r JOIN sheet s ON s.id = r.sheet_id
      WHERE s.workbook_id = ? AND r.deleted_at IS NULL`,
    workbookId,
  )
  if (!rows.length) return { updated: 0, cycles: [], errors: [], criticalPath: [] }

  const hpd = hoursPerDaySetting()
  const byId = new Map(rows.map((r) => [r.id, r]))
  const ids = new Set(byId.keys())
  const deps = all<Dep>(
    `SELECT succ_row_id, pred_row_id, dep_type, lag, lag_unit FROM row_dependency`,
  ).filter((d) => ids.has(d.succ_row_id) && ids.has(d.pred_row_id))

  const preds = new Map<number, Dep[]>()
  const succs = new Map<number, Dep[]>()
  for (const d of deps) {
    ;(preds.get(d.succ_row_id) ?? preds.set(d.succ_row_id, []).get(d.succ_row_id)!).push(d)
    ;(succs.get(d.pred_row_id) ?? succs.set(d.pred_row_id, []).get(d.pred_row_id)!).push(d)
  }

  // ---- 2. cycle check BEFORE anything is written ---------------------------
  const indeg = new Map<number, number>()
  for (const id of ids) indeg.set(id, preds.get(id)?.length ?? 0)
  const q = [...ids].filter((id) => (indeg.get(id) ?? 0) === 0)
  const order: number[] = []
  while (q.length) {
    const id = q.shift()!
    order.push(id)
    for (const d of succs.get(id) ?? []) {
      const n = (indeg.get(d.succ_row_id) ?? 0) - 1
      indeg.set(d.succ_row_id, n)
      if (n === 0) q.push(d.succ_row_id)
    }
  }
  if (order.length !== ids.size) {
    const inCycle = [...ids].filter((id) => !order.includes(id))
    for (const id of inCycle) {
      run("UPDATE row SET schedule_error='cycle', schedule_rev=schedule_rev+1 WHERE id=?", id)
    }
    // No dates are applied on a cycle — a partial schedule is worse than a
    // rejected edit (§7.8 step 2).
    return { updated: 0, cycles: [inCycle], errors: inCycle.map((id) => ({ rowId: id, error: 'cycle' })), criticalPath: [] }
  }

  const sheetCal = new Map<number, Cal>()
  const calFor = (sheetId: number): Cal => {
    let c = sheetCal.get(sheetId)
    if (!c) {
      const s = get<{ calendar_id: number | null }>('SELECT calendar_id FROM sheet WHERE id=?', sheetId)
      c = loadCalendar(s?.calendar_id ?? null)
      sheetCal.set(sheetId, c)
    }
    return c
  }

  const anchor = opts.anchor ?? iso(new Date())
  const start = new Map<number, Date>()
  const end = new Map<number, Date>()
  const errors: Array<{ rowId: number; error: string }> = []
  let updated = 0

  // ---- 3. forward pass -----------------------------------------------------
  for (const id of order) {
    const r = byId.get(id)!
    const cal = calFor(r.sheet_id)
    const isParent = rows.some((x) => x.parent_row_id === id)

    // Parents roll up from children unless they carry explicit dates (§7.8 step 5).
    if (isParent && r.duration == null) continue

    if (r.schedule_mode === 'manual' && (r.computed_start || r.computed_end || r.constraint_date)) {
      // A pinned ETA is not moved by predecessors. Successors wait on that
      // ETA, not on the End column.
      const eta = rowEta(r)
      const s = parse(r.computed_start || eta || r.computed_end!)
      const e = parse(eta || r.computed_start!)
      start.set(id, s); end.set(id, e)
      continue
    }

    const myPreds = preds.get(id) ?? []
    let earliest: Date | null = null
    for (const d of myPreds) {
      const ps = start.get(d.pred_row_id)
      const pe = end.get(d.pred_row_id)
      if (!ps || !pe) continue
      const unit = (d.lag_unit === 'ed' ? 'ed' : 'd') as 'd' | 'ed'
      let cand: Date
      switch (d.dep_type) {
        case 'SS': cand = shift(ps, d.lag, cal, unit); break
        case 'FF': {
          const fin = shift(pe, d.lag, cal, unit)
          const dur = r.duration ?? 1
          cand = new Date(fin)
          let back = dur - 1, guard = 0
          while (back > 0 && guard++ < 2000) {
            cand.setUTCDate(cand.getUTCDate() - 1)
            if (isWorking(cand, cal)) back--
          }
          break
        }
        case 'SF': cand = shift(ps, d.lag, cal, unit); break
        case 'FS':
        default: {
          const after = new Date(pe); after.setUTCDate(after.getUTCDate() + 1)
          cand = shift(nextWorking(after, cal), d.lag, cal, unit)
        }
      }
      if (!earliest || cand > earliest) earliest = cand
    }

    let s: Date
    // constraint_date is an ETA (pinned or calculated), never a start, except
    // for an explicit start-no-earlier-than.
    if (r.constraint_kind === 'snet' && r.constraint_date) {
      const c = parse(r.constraint_date)
      s = earliest && earliest > c ? earliest : c
    } else if (earliest) s = earliest
    else if (r.computed_start) s = parse(r.computed_start)
    else {
      // No predecessors, no constraint, no typed start: don't invent "today".
      errors.push({ rowId: id, error: 'missing_anchor' })
      run("UPDATE row SET schedule_error='missing_anchor', schedule_rev=schedule_rev+1 WHERE id=?", id)
      continue
    }

    s = nextWorking(s, cal)
    const dur = r.is_milestone ? 0 : (r.duration ?? 1)
    const e = addWorkingDays(s, dur, cal, r.duration_unit as DurUnit, hpd)
    start.set(id, s); end.set(id, e)
    const driven = myPreds.length > 0 && earliest != null
    if (driven) {
      // The calculated finish is the ETA. The End column stays whatever it was.
      run(
        `UPDATE row SET computed_start=?, constraint_kind='eta', constraint_date=?,
           schedule_error=NULL, schedule_rev=schedule_rev+1, updated_at=? WHERE id=?`,
        iso(s), iso(e), now(), id,
      )
    } else {
      run(
        'UPDATE row SET computed_start=?, computed_end=?, schedule_error=NULL, schedule_rev=schedule_rev+1, updated_at=? WHERE id=?',
        iso(s), iso(e), now(), id,
      )
    }
    updated++
  }

  // ---- 5. parent rollup (deepest first) -----------------------------------
  const depth = (r: SchedRow): number => {
    let d = 0, cur = r
    while (cur.parent_row_id) { const p = byId.get(cur.parent_row_id); if (!p) break; cur = p; d++ }
    return d
  }
  for (const r of [...rows].sort((a, b) => depth(b) - depth(a))) {
    const kids = rows.filter((x) => x.parent_row_id === r.id)
    if (!kids.length) continue
    // §7.8 step 5: roll up ONLY when the parent has no dates of its own. A task
    // with its own duration and a subtask child keeps its duration — otherwise
    // the child silently redefines the parent's span.
    if (r.duration != null || r.schedule_mode === 'manual') continue
    const ks = kids.map((k) => start.get(k.id)).filter(Boolean) as Date[]
    const ke = kids.map((k) => end.get(k.id)).filter(Boolean) as Date[]
    if (!ks.length || !ke.length) continue
    const s = new Date(Math.min(...ks.map((d) => d.getTime())))
    const e = new Date(Math.max(...ke.map((d) => d.getTime())))
    start.set(r.id, s); end.set(r.id, e)
    run(
      'UPDATE row SET computed_start=?, computed_end=?, schedule_error=NULL, schedule_rev=schedule_rev+1 WHERE id=?',
      iso(s), iso(e), r.id,
    )
    updated++
  }

  // ---- 6. backward pass: slack + critical path ----------------------------
  // Late dates must respect the dependency TYPE. Treating every edge as
  // finish-to-start makes slack meaningless wherever an SS or FF link exists.
  const projEndMs = Math.max(...[...end.values()].map((d) => d.getTime()), parse(anchor).getTime())
  const projEnd = new Date(projEndMs)
  const lateStart = new Map<number, Date>()
  const lateFinish = new Map<number, Date>()

  for (const id of [...order].reverse()) {
    const r = byId.get(id)
    const s = start.get(id)
    const e = end.get(id)
    if (!r || !s || !e) continue
    const cal = calFor(r.sheet_id)
    const dur = r.is_milestone ? 0 : (r.duration ?? 1)
    const mySuccs = succs.get(id) ?? []

    let lf: Date | null = null
    for (const d of mySuccs) {
      const unit = (d.lag_unit === 'ed' ? 'ed' : 'd') as 'd' | 'ed'
      const sLS = lateStart.get(d.succ_row_id)
      const sLF = lateFinish.get(d.succ_row_id)
      let cand: Date | null = null
      switch (d.dep_type) {
        case 'FS': // predecessor must finish one working day before successor starts
          if (sLS) cand = subWorkingDays(sLS, 1 + Math.max(0, d.lag), cal)
          break
        case 'SS': { // starts are tied: LS_pred = LS_succ - lag
          if (sLS) {
            const ls = shift(sLS, -d.lag, cal, unit)
            cand = addWorkingDays(ls, dur, cal, r.duration_unit as DurUnit, hpd)
          }
          break
        }
        case 'FF': // finishes are tied
          if (sLF) cand = shift(sLF, -d.lag, cal, unit)
          break
        case 'SF': { // successor finishes before predecessor starts
          if (sLF) {
            const ls = shift(sLF, -d.lag, cal, unit)
            cand = addWorkingDays(ls, dur, cal, r.duration_unit as DurUnit, hpd)
          }
          break
        }
      }
      if (cand && (!lf || cand < lf)) lf = cand
    }
    const finalLf = lf ?? projEnd
    lateFinish.set(id, finalLf)
    lateStart.set(id, dur <= 1 ? new Date(finalLf) : subWorkingDays(finalLf, dur - 1, cal))
  }

  const critical: number[] = []
  for (const id of order) {
    const r = byId.get(id)
    const e = end.get(id)
    if (!r || !e) continue
    const cal = calFor(r.sheet_id)
    const lf = lateFinish.get(id) ?? projEnd
    const slackDays = wdDiff(e, lf, cal)      // in working days
    const crit = slackDays <= 0 ? 1 : 0
    if (crit) critical.push(id)
    run('UPDATE row SET total_slack=?, on_critical_path=? WHERE id=?', slackDays, crit, id)
  }

  // Dates settled — keep the auto month labels in step with them (§17.10).
  try { syncMonthLabels(workbookId) } catch { /* labels must never break scheduling */ }

  return { updated, cycles: [], errors, criticalPath: critical }
}

/* ---------------- auto month labels (§17.10) ---------------- */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const

export function monthLabelConfig(): { enabled: boolean; prefix: string; basis: 'start' | 'end' } {
  try {
    const raw = get<{ value: string }>("SELECT value FROM app_setting WHERE key='month_labels'")?.value
    if (!raw) return { enabled: false, prefix: '', basis: 'start' }
    const v = JSON.parse(raw) as { enabled?: boolean; prefix?: string; basis?: string }
    return {
      enabled: !!v.enabled,
      prefix: typeof v.prefix === 'string' ? v.prefix : '',
      // The START month is the default: "when does this work begin" is the
      // planning question the label answers.
      basis: v.basis === 'end' ? 'end' : 'start',
    }
  } catch { return { enabled: false, prefix: '', basis: 'start' } }
}

export function monthLabelFor(dateIso: string, prefix: string): string {
  const [y, m] = dateIso.split('-')
  return `${prefix ? prefix + '-' : ''}${MONTHS[Number(m) - 1]}-${y}`
}

/**
 * A task STARTING 2026-12-01 carries the label `dec-2026` (or `pan-dec-2026`
 * with prefix "pan" from the admin dashboard) — added automatically, and it
 * FOLLOWS the date when scheduling moves it. The basis is configurable
 * (start by default, end if the admin prefers due-month bucketing). Only labels that exactly
 * match the configured format are managed; hand-added labels (JAN-2027 etc.)
 * are never touched. Tasks and subtasks only — FEAT/EPIC spans roll up.
 * Needed catalog entries are auto-created (category 'month-auto') so the
 * catalog-only rule and every label filter keep working.
 */
/** Strip every label managed under a given prefix — used when the prefix changes. */
export function clearMonthLabels(workbookId: number, prefix: string): number {
  const managed = new RegExp(`^${prefix ? prefix + '-' : ''}(${MONTHS.join('|')})-\\d{4}$`)
  let removed = 0
  for (const l of all<{ row_id: number; name: string }>(
    `SELECT rl.row_id, rl.name FROM row_label rl JOIN row r ON r.id=rl.row_id
       JOIN sheet s ON s.id=r.sheet_id WHERE s.workbook_id=?`, workbookId,
  )) {
    if (managed.test(l.name)) { run('DELETE FROM row_label WHERE row_id=? AND name=?', l.row_id, l.name); removed++ }
  }
  return removed
}

export function syncMonthLabels(workbookId: number): number {
  const cfg = monthLabelConfig()
  // No prefix, no auto month label: an unprefixed stamp (bare "dec-2026")
  // would be indistinguishable from a hand-made label, so the feature only
  // acts when a prefix marks its territory.
  if (!cfg.enabled || !cfg.prefix) return 0
  const managed = new RegExp(`^${cfg.prefix ? cfg.prefix + '-' : ''}(${MONTHS.join('|')})-\\d{4}$`)
  const rows = all<{ id: number; computed_start: string | null; computed_end: string | null }>(
    `SELECT r.id, r.computed_start, r.computed_end FROM row r JOIN sheet s ON s.id=r.sheet_id
      WHERE s.workbook_id=? AND r.deleted_at IS NULL AND r.level IN ('task','subtask')`,
    workbookId,
  )
  const labelsByRow = new Map<number, string[]>()
  for (const l of all<{ row_id: number; name: string }>(
    `SELECT rl.row_id, rl.name FROM row_label rl JOIN row r ON r.id=rl.row_id
       JOIN sheet s ON s.id=r.sheet_id WHERE s.workbook_id=?`, workbookId,
  )) { (labelsByRow.get(l.row_id) ?? labelsByRow.set(l.row_id, []).get(l.row_id)!).push(l.name) }

  let changed = 0
  const ensured = new Set<string>()
  for (const r of rows) {
    const basisDate = cfg.basis === 'end' ? r.computed_end : r.computed_start
    const wanted = basisDate ? monthLabelFor(basisDate, cfg.prefix) : null
    const have = labelsByRow.get(r.id) ?? []
    for (const name of have) {
      if (managed.test(name) && name !== wanted) {
        run('DELETE FROM row_label WHERE row_id=? AND name=?', r.id, name)
        changed++
      }
    }
    if (wanted && !have.includes(wanted)) {
      if (!ensured.has(wanted)) {
        if (!get('SELECT 1 FROM label_catalog WHERE name=?', wanted)) {
          const pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM label_catalog')?.m ?? -1) + 1
          run(
            `INSERT INTO label_catalog (name, color, category, position, created_at, updated_at)
             VALUES (?, '#8250df', 'month-auto', ?, ?, ?)`, wanted, pos, now(), now(),
          )
        }
        ensured.add(wanted)
      }
      run('INSERT INTO row_label (row_id, name) VALUES (?, ?) ON CONFLICT DO NOTHING', r.id, wanted)
      changed++
    }
  }
  return changed
}

/**
 * Dry-run a date edit and report everything it would move, grouped by sheet —
 * the §7.8 cross-sheet blast-radius preview. Nothing is written.
 */
export function previewShift(workbookId: number, rowId: number, newStart: string, newEnd: string) {
  const before = all<{ id: number; sheet_id: number; issue_key: string | null; summary: string; computed_start: string | null; computed_end: string | null }>(
    `SELECT r.id, r.sheet_id, r.issue_key, r.summary, r.computed_start, r.computed_end
       FROM row r JOIN sheet s ON s.id=r.sheet_id
      WHERE s.workbook_id=? AND r.deleted_at IS NULL`, workbookId,
  )
  const snapshot = new Map(before.map((r) => [r.id, r]))
  const orig = snapshot.get(rowId)
  if (!orig) return { ok: false as const, reason: 'row_not_found' }

  // Apply, recompute, diff, then roll everything back.
  run('UPDATE row SET computed_start=?, computed_end=?, schedule_mode=? WHERE id=?', newStart, newEnd, 'manual', rowId)
  const res = recompute(workbookId)
  const after = all<{ id: number; sheet_id: number; computed_start: string | null; computed_end: string | null }>(
    `SELECT r.id, r.sheet_id, r.computed_start, r.computed_end FROM row r
       JOIN sheet s ON s.id=r.sheet_id WHERE s.workbook_id=? AND r.deleted_at IS NULL`, workbookId,
  )
  const moved = after
    .filter((a) => {
      const b = snapshot.get(a.id)
      return b && a.id !== rowId && (b.computed_start !== a.computed_start || b.computed_end !== a.computed_end)
    })
    .map((a) => {
      const b = snapshot.get(a.id)!
      return {
        rowId: a.id, sheetId: a.sheet_id, issueKey: b.issue_key, summary: b.summary,
        from: { start: b.computed_start, end: b.computed_end },
        to: { start: a.computed_start, end: a.computed_end },
      }
    })

  for (const b of before) {
    run('UPDATE row SET computed_start=?, computed_end=? WHERE id=?', b.computed_start, b.computed_end, b.id)
  }
  run('UPDATE row SET schedule_mode=? WHERE id=?', 'auto', rowId)
  recompute(workbookId)

  const bySheet = new Map<number, number>()
  for (const m of moved) bySheet.set(m.sheetId, (bySheet.get(m.sheetId) ?? 0) + 1)
  const sheets = [...bySheet.entries()].map(([id, count]) => ({
    sheetId: id,
    name: get<{ name: string }>('SELECT name FROM sheet WHERE id=?', id)?.name ?? '?',
    count,
    crossSheet: id !== orig.sheet_id,
  }))
  return { ok: true as const, moved, sheets, crossSheet: sheets.some((s) => s.crossSheet), cycles: res.cycles }
}

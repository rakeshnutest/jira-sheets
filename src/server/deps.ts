/**
 * Predecessor scoping — SPEC §5.7.
 *
 * Which rows may be a predecessor depends on the level of the row you're
 * editing. The scope is hierarchy-aware so the picker offers the handful of
 * genuinely plausible targets instead of every row in the workbook:
 *
 *   EPIC     → other EPICs                     (the cross-epic gate)
 *   FEAT     → FEATs and TASKs in the SAME epic, plus other EPICs
 *   TASK     → siblings in the SAME FEAT first, then anything in the SAME epic
 *   SUBTASK  → siblings under the SAME TASK first, then the SAME FEAT
 *
 * Anything wider ("other epics") stays reachable but is a separate, labelled
 * group — because a cross-epic dependency is a real commitment between teams
 * and shouldn't be one mis-click away.
 *
 * Enforced here, server-side: the picker narrowing the list is a convenience,
 * never the control.
 */
import { all, get } from './db/index.ts'

export type Level = 'epic' | 'feat' | 'task' | 'subtask'

type Cand = {
  id: number; serial: number | null; level: string; summary: string
  issueKey: string | null; sheetId: number; sheetName: string; shortCode: string | null
  token: string; stage: string | null; start: string | null; end: string | null
}

type RowLite = {
  id: number; sheet_id: number; level: string; parent_row_id: number | null
  serial: number | null; summary: string; issue_key: string | null
}

const lite = (id: number) =>
  get<RowLite>(
    'SELECT id, sheet_id, level, parent_row_id, serial, summary, issue_key FROM row WHERE id=? AND deleted_at IS NULL',
    id,
  )

/** Nearest ancestor at a given level. */
function ancestorAt(rowId: number, level: Level): RowLite | undefined {
  let cur = lite(rowId)
  let guard = 0
  while (cur && guard++ < 10) {
    if (cur.level === level) return cur
    if (!cur.parent_row_id) return undefined
    cur = lite(cur.parent_row_id)
  }
  return undefined
}

function toCand(r: RowLite, selfSheetId: number): Cand {
  const sh = get<{ name: string; short_code: string | null }>(
    'SELECT name, short_code FROM sheet WHERE id=?', r.sheet_id,
  )
  const sched = get<{ stage: string | null; computed_start: string | null; computed_end: string | null }>(
    'SELECT stage, computed_start, computed_end FROM row WHERE id=?', r.id,
  )
  const cross = r.sheet_id !== selfSheetId
  return {
    id: r.id, serial: r.serial, level: r.level, summary: r.summary, issueKey: r.issue_key,
    sheetId: r.sheet_id, sheetName: sh?.name ?? '?', shortCode: sh?.short_code ?? null,
    // §5.7 token form: bare serial locally, SHEETCODE!serial across sheets
    token: cross ? `${sh?.short_code ?? '?'}!${r.serial ?? '?'}` : String(r.serial ?? '?'),
    stage: sched?.stage ?? null, start: sched?.computed_start ?? null, end: sched?.computed_end ?? null,
  }
}

/** Every ancestor id of a row. A row waiting on its own parent is circular:
 *  the parent's span is derived from its children, so the child would be
 *  waiting on itself. These must never be *offered*, not merely rejected. */
function ancestors(rowId: number): Set<number> {
  const out = new Set<number>()
  let cur = lite(rowId)
  let guard = 0
  while (cur?.parent_row_id && guard++ < 10) {
    out.add(cur.parent_row_id)
    cur = lite(cur.parent_row_id)
  }
  return out
}

/** Every descendant id of a row, so a row can never depend on its own subtree. */
function descendants(rowId: number): Set<number> {
  const out = new Set<number>()
  const walk = (id: number) => {
    for (const k of all<{ id: number }>('SELECT id FROM row WHERE parent_row_id=? AND deleted_at IS NULL', id)) {
      if (out.has(k.id)) continue
      out.add(k.id)
      walk(k.id)
    }
  }
  walk(rowId)
  return out
}

export type CandidateGroup = { id: string; label: string; hint?: string; candidates: Cand[] }

export function candidates(rowId: number): { ok: false; reason: string } | { ok: true; level: string; groups: CandidateGroup[] } {
  const self = lite(rowId)
  if (!self) return { ok: false, reason: 'row_not_found' }

  const workbookId = get<{ workbook_id: number }>('SELECT workbook_id FROM sheet WHERE id=?', self.sheet_id)?.workbook_id
  const banned = descendants(rowId)
  for (const a of ancestors(rowId)) banned.add(a)
  banned.add(rowId)
  const existing = new Set(
    all<{ pred_row_id: number }>('SELECT pred_row_id FROM row_dependency WHERE succ_row_id=?', rowId)
      .map((d) => d.pred_row_id),
  )
  const usable = (r: RowLite) => !banned.has(r.id) && !existing.has(r.id)

  const C = (rows: RowLite[]) => rows.map((r) => toCand(r, self.sheet_id))

  const inSheet = (levels: string[], sheetId = self.sheet_id) =>
    all<RowLite>(
      `SELECT id, sheet_id, level, parent_row_id, serial, summary, issue_key
         FROM row WHERE sheet_id=? AND deleted_at IS NULL AND level IN (${levels.map(() => '?').join(',')})
        ORDER BY position`,
      sheetId, ...levels,
    ).filter(usable)

  const otherEpics = all<RowLite>(
    `SELECT r.id, r.sheet_id, r.level, r.parent_row_id, r.serial, r.summary, r.issue_key
       FROM row r JOIN sheet s ON s.id=r.sheet_id
      WHERE s.workbook_id=? AND r.level='epic' AND r.sheet_id<>? AND r.deleted_at IS NULL
      ORDER BY s.position`,
    workbookId ?? 0, self.sheet_id,
  ).filter(usable)

  /**
   * One group per other epic, containing that epic plus the work inside it, so
   * a cross-epic dependency can target a specific FEAT or TASK rather than only
   * the epic as a whole.
   */
  const otherSheets = all<{ id: number; name: string; short_code: string | null; epic_issue_key: string | null }>(
    `SELECT id, name, short_code, epic_issue_key FROM sheet
      WHERE workbook_id=? AND id<>? AND archived_at IS NULL ORDER BY position`,
    workbookId ?? 0, self.sheet_id,
  )
  const crossGroups = (levels: string[]): CandidateGroup[] =>
    otherSheets.map((sh) => {
      const rows = inSheet(levels, sh.id)
      return {
        id: `epic_${sh.id}`,
        label: `${sh.name}${sh.epic_issue_key ? ` · ${sh.epic_issue_key}` : ''}`,
        hint: 'Another epic — a cross-epic dependency.',
        candidates: C(rows),
      }
    }).filter((g) => g.candidates.length)

  const groups: CandidateGroup[] = []

  if (self.level === 'epic') {
    groups.push({
      id: 'other_epics', label: 'Other epics',
      hint: 'Whole epics.',
      candidates: C(otherEpics),
    })
    // An epic may also wait on specific work inside another epic.
    groups.push(...crossGroups(['feat', 'task']))
  } else if (self.level === 'feat') {
    const epic = ancestorAt(rowId, 'epic')
    groups.push({
      id: 'same_epic', label: `Same epic${epic ? ` — ${epic.summary}` : ''}`,
      hint: 'Other FEATs and TASKs under this epic.',
      candidates: C(inSheet(['feat', 'task'])),
    })
    groups.push({ id: 'other_epics', label: 'Other epics (whole)', hint: 'Cross-epic.', candidates: C(otherEpics) })
    groups.push(...crossGroups(['feat', 'task']))
  } else if (self.level === 'task') {
    const feat = ancestorAt(rowId, 'feat')
    const epic = ancestorAt(rowId, 'epic')
    const sameFeatIds = new Set<number>()
    if (feat) for (const d of descendants(feat.id)) sameFeatIds.add(d)
    // the FEAT itself is an ancestor, so it is already excluded by `banned`
    const all1 = inSheet(['epic', 'feat', 'task', 'subtask'])
    groups.push({
      id: 'same_feat', label: `Same FEAT${feat ? ` — ${feat.summary}` : ''}`,
      hint: 'Sibling tasks and subtasks under the same FEAT.',
      candidates: C(all1.filter((r) => sameFeatIds.has(r.id))),
    })
    groups.push({
      id: 'same_epic', label: `Elsewhere in this epic${epic ? ` — ${epic.summary}` : ''}`,
      hint: 'Other FEATs and their tasks under the same epic.',
      candidates: C(all1.filter((r) => !sameFeatIds.has(r.id) && r.level !== 'epic')),
    })
    groups.push({ id: 'other_epics', label: 'Other epics (whole)', hint: 'Cross-epic.', candidates: C(otherEpics) })
    groups.push(...crossGroups(['feat', 'task', 'subtask']))
  } else {
    const task = ancestorAt(rowId, 'task')
    const feat = ancestorAt(rowId, 'feat')
    const sameTask = task ? [...descendants(task.id)] : []
    const all1 = inSheet(['feat', 'task', 'subtask'])
    groups.push({
      id: 'same_task', label: `Same TASK${task ? ` — ${task.summary}` : ''}`,
      candidates: C(all1.filter((r) => sameTask.includes(r.id))),
    })
    groups.push({
      id: 'same_feat', label: `Same FEAT${feat ? ` — ${feat.summary}` : ''}`,
      candidates: C(all1.filter((r) => !sameTask.includes(r.id))),
    })
    groups.push({ id: 'other_epics', label: 'Other epics (whole)', hint: 'Cross-epic.', candidates: C(otherEpics) })
    groups.push(...crossGroups(['feat', 'task']))
  }

  return { ok: true, level: self.level, groups: groups.filter((g) => g.candidates.length) }
}

/** The authority for whether an edge is allowed. The picker just mirrors it. */
export function validate(succId: number, predId: number): { ok: true } | { ok: false; code: string; message: string } {
  const succ = lite(succId)
  const pred = lite(predId)
  if (!succ || !pred) return { ok: false, code: 'not_found', message: 'Row not found' }
  if (succId === predId) return { ok: false, code: 'self', message: 'A row cannot depend on itself' }

  if (descendants(succId).has(predId)) {
    return {
      ok: false, code: 'own_subtree',
      message: `${pred.summary} sits under ${succ.summary} — a row cannot wait on its own child.`,
    }
  }
  if (descendants(predId).has(succId)) {
    return {
      ok: false, code: 'own_ancestor',
      message: `${pred.summary} is a parent of ${succ.summary}. Parents already span their children.`,
    }
  }

  const allowed = candidates(succId)
  if (!allowed.ok) return { ok: false, code: 'not_found', message: 'Row not found' }
  const ok = allowed.groups.some((g) => g.candidates.some((c) => c.id === predId))
  if (!ok) {
    const lv = succ.level.toUpperCase()
    const rule =
      succ.level === 'epic' ? 'an EPIC can only depend on another EPIC'
      : succ.level === 'feat' ? 'a FEAT can depend on FEATs and TASKs in the same epic, or on another epic'
      : succ.level === 'task' ? 'a TASK can depend on rows in the same FEAT, elsewhere in the same epic, or on another epic'
      : 'a SUBTASK can depend on rows under the same TASK or FEAT'
    return {
      ok: false, code: 'out_of_scope',
      message: `Not allowed for a ${lv}: ${rule}.`,
    }
  }
  return { ok: true }
}

/** Would adding succ←pred close a loop? Checked before any write (§7.8). */
export function wouldCycle(succId: number, predId: number): number[] | null {
  const edges = all<{ succ_row_id: number; pred_row_id: number }>(
    'SELECT succ_row_id, pred_row_id FROM row_dependency',
  )
  const preds = new Map<number, number[]>()
  for (const e of edges) {
    const list = preds.get(e.succ_row_id) ?? []
    list.push(e.pred_row_id)
    preds.set(e.succ_row_id, list)
  }
  ;(preds.get(succId) ?? preds.set(succId, []).get(succId)!).push(predId)

  // Walk back from succ; if we reach succ again, the new edge closed a loop.
  const path: number[] = []
  const seen = new Set<number>()
  const dfs = (id: number): number[] | null => {
    if (path.includes(id)) return [...path.slice(path.indexOf(id)), id]
    if (seen.has(id)) return null
    seen.add(id)
    path.push(id)
    for (const p of preds.get(id) ?? []) {
      const hit = dfs(p)
      if (hit) return hit
    }
    path.pop()
    return null
  }
  return dfs(succId)
}

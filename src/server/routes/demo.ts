/**
 * Demo mode — lets you walk the whole UI workflow without a Jira connection.
 *
 * Everything is local SQLite, which is already the store of record (§4), so the
 * views are driven by the real schema and the real §7.8 scheduling engine — not
 * by mock JSON. Pushes are refused while demo mode is on, so demo state can
 * never be mistaken for something that reached a tracker.
 */
import type { FastifyInstance } from 'fastify'
import { all, get, run, tx, now } from '../db/index.ts'
import { log } from '../log.ts'
import { recompute, iso } from '../schedule.ts'
import { putSetting } from './setup.ts'

export const isDemo = () =>
  get<{ value: string | null }>("SELECT value FROM app_setting WHERE key='demo_mode'")?.value === '1'

const DEFAULT_FIELDS: Array<[string, string, string, string, number, number]> = [
  // key, label, kind, levels, width, hidden
  ['summary', 'Summary', 'text', '["feat","task","subtask"]', 300, 0],
  ['description', 'Description', 'longtext', '["feat","task","subtask"]', 180, 1],
  ['priority', 'Priority', 'select', '["feat","task","subtask"]', 110, 0],
  ['kpi_alignment', 'KPI alignment', 'multiselect', '["feat","task"]', 150, 0],
  ['owner', 'Owner', 'user', '["feat","task","subtask"]', 130, 0],
  ['co_owner', 'Co-owner', 'user', '["feat","task"]', 130, 1],
  ['reviewer', 'Reviewer', 'user', '["feat","task"]', 130, 1],
  ['component', 'Component', 'select', '["epic","feat","task","subtask"]', 130, 0],
  ['subcomponent', 'Sub-component', 'select', '["epic","feat","task","subtask"]', 140, 0],
  ['links', 'Links', 'links', '["epic","feat","task","subtask"]', 90, 0],
  ['labels', 'Labels', 'labels', '["epic","feat","task","subtask"]', 150, 0],
]

const PEOPLE = [
  ['rkumar', 'R. Kumar'], ['asharma', 'A. Sharma'], ['pnair', 'P. Nair'], ['mdas', 'M. Das'],
]
const KPIS: Array<[string, string, string]> = [
  ['latency', 'P99 latency < 200ms', 'blue'],
  ['uptime', '99.95% uptime', 'green'],
  ['onboarding', 'Onboarding < 5 min', 'purple'],
  ['cost', 'Infra cost −15%', 'amber'],
  ['techdebt', 'Tech debt paydown', 'grey'],
]
const COMPONENTS = ['Auth', 'Billing', 'Mobile', 'Platform', 'Data']
const SUBCOMPONENTS = ['API', 'Web UI', 'Worker', 'Schema', 'Infra']

const EXTRA_LABELS: Array<[string, string]> = [
  ['platform', 'blue'], ['q1-goal', 'green'], ['security', 'red'],
  ['mobile', 'purple'], ['infra', 'amber'], ['wip', 'grey'],
]

/** Business-day offset from a Monday anchor, so the demo Gantt always looks sane. */
function anchorMonday(): Date {
  const d = new Date()
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 14) // two weeks back, Monday
  return d
}
const plus = (base: Date, days: number) => {
  const d = new Date(base)
  d.setUTCDate(d.getUTCDate() + days)
  return iso(d)
}

type SeedRow = {
  level: 'feat' | 'task' | 'subtask'
  key: string | null
  summary: string
  stage: string
  dur: number
  pred?: string          // another seed row's key, or "SHEET:key" cross-sheet
  predType?: 'FS' | 'SS' | 'FF'
  lag?: number
  owner?: string
  reviewer?: string
  pri?: string
  kpi?: string[]
  labels?: string[]
  committed: number | null
  blocked?: boolean
  links?: number
  spawn?: 'testing' | 'automation'
  startAt?: number       // business-day offset for anchored rows
  manual?: boolean
}

const SHEETS: Array<{ name: string; code: string; key: string; owner: string; component?: string; subcomponent?: string; rows: SeedRow[] }> = [
  {
    name: 'Unified Auth', code: 'UA', key: 'PROJ-123', owner: 'rkumar',
    component: 'Auth', subcomponent: 'API',
    rows: [
      { level: 'feat', key: 'PROJ-456', summary: 'SSO handshake', stage: 'in_progress', dur: 0, owner: 'rkumar', reviewer: 'pnair', pri: 'High', kpi: ['latency'], labels: ['platform', 'q1-goal'], committed: 1, links: 2 },
      { level: 'task', key: 'PROJ-460', summary: 'Build OIDC shim', stage: 'done', dur: 12, startAt: 0, owner: 'asharma', reviewer: 'pnair', pri: 'High', kpi: ['latency'], labels: ['platform'], committed: 1, links: 1 },
      { level: 'subtask', key: 'PROJ-468', summary: 'Handle PKCE edge case', stage: 'in_progress', dur: 8, pred: 'PROJ-460', predType: 'SS', owner: 'asharma', pri: 'Medium', committed: 1 },
      { level: 'task', key: 'PROJ-501', summary: '[Testing] Build OIDC shim', stage: 'testing_pending', dur: 6, pred: 'PROJ-460', lag: 2, owner: 'pnair', pri: 'High', kpi: ['latency'], labels: ['testing', 'spawned', 'platform'], committed: 1, spawn: 'testing', links: 1 },
      { level: 'task', key: 'PROJ-502', summary: '[Automation] Build OIDC shim', stage: 'to_start', dur: 10, pred: 'PROJ-501', owner: 'pnair', pri: 'Medium', labels: ['automation', 'spawned'], committed: 1, spawn: 'automation' },
      { level: 'task', key: 'PROJ-461', summary: 'Token refresh rotation', stage: 'in_progress', dur: 11, pred: 'PROJ-460', predType: 'FF', owner: 'rkumar', pri: 'Medium', kpi: ['uptime'], labels: ['platform', 'security'], committed: 1, blocked: true },
      { level: 'task', key: 'PROJ-462', summary: 'Audit log hooks', stage: 'in_progress', dur: 9, pred: 'PROJ-461', owner: 'pnair', pri: 'Medium', kpi: ['techdebt'], labels: ['platform'], committed: null },
      { level: 'feat', key: 'PROJ-470', summary: 'Session store', stage: 'to_start', dur: 0, owner: 'mdas', pri: 'Low', kpi: ['uptime'], labels: ['infra'], committed: null },
      { level: 'task', key: 'PROJ-471', summary: 'Redis adapter', stage: 'to_start', dur: 14, pred: 'PROJ-462', owner: 'mdas', pri: 'Low', labels: ['infra'], committed: 0 },
      { level: 'task', key: null, summary: 'Session migration script', stage: 'to_start', dur: 10, pred: 'PROJ-471', owner: 'mdas', pri: 'Low', committed: null },
    ],
  },
  {
    name: 'Billing v2', code: 'BV', key: 'PROJ-204', owner: 'asharma',
    component: 'Billing', subcomponent: 'Worker',
    rows: [
      { level: 'feat', key: 'PROJ-610', summary: 'Metered usage pipeline', stage: 'in_progress', dur: 0, owner: 'asharma', reviewer: 'rkumar', pri: 'High', kpi: ['cost'], labels: ['q1-goal'], committed: 1, links: 1 },
      { level: 'task', key: 'PROJ-611', summary: 'Usage event ingest', stage: 'in_progress', dur: 15, pred: 'UA:PROJ-460', owner: 'asharma', pri: 'High', kpi: ['cost'], labels: ['q1-goal'], committed: 1, links: 1 },
      { level: 'task', key: 'PROJ-612', summary: 'Rating engine', stage: 'to_start', dur: 12, pred: 'PROJ-611', owner: 'mdas', pri: 'High', kpi: ['cost'], committed: 1 },
      { level: 'task', key: 'PROJ-613', summary: 'Invoice PDF renderer', stage: 'to_start', dur: 8, pred: 'PROJ-612', owner: 'pnair', pri: 'Medium', committed: 0 },
      { level: 'feat', key: 'PROJ-620', summary: 'Dunning emails', stage: 'to_start', dur: 0, owner: 'pnair', pri: 'Low', committed: null },
      { level: 'task', key: 'PROJ-621', summary: 'Retry schedule', stage: 'to_start', dur: 6, pred: 'PROJ-613', owner: 'pnair', pri: 'Low', committed: null },
    ],
  },
  {
    name: 'Mobile shell', code: 'MS', key: 'PROJ-310', owner: 'pnair',
    component: 'Mobile', subcomponent: 'Web UI',
    rows: [
      { level: 'feat', key: 'PROJ-700', summary: 'Offline cache', stage: 'done', dur: 0, owner: 'pnair', pri: 'Medium', kpi: ['onboarding'], labels: ['mobile'], committed: 1, links: 2 },
      { level: 'task', key: 'PROJ-701', summary: 'Local store schema', stage: 'done', dur: 9, startAt: 0, owner: 'pnair', pri: 'Medium', labels: ['mobile'], committed: 1, links: 1 },
      { level: 'task', key: 'PROJ-702', summary: '[Testing] Local store schema', stage: 'testing_done', dur: 5, pred: 'PROJ-701', owner: 'mdas', pri: 'Medium', labels: ['testing', 'spawned'], committed: 1, spawn: 'testing', links: 1 },
      { level: 'task', key: 'PROJ-703', summary: '[Automation] Local store schema', stage: 'automation_done', dur: 7, pred: 'PROJ-702', owner: 'mdas', pri: 'Low', labels: ['automation', 'spawned'], committed: 1 },
    ],
  },
]

export function seedDemo(): { workbookId: number } {
  const t0 = now()
  const anchor = anchorMonday()

  return tx(() => {
    // people
    const userIds = new Map<string, number>()
    PEOPLE.forEach(([username, display], i) => {
      run(
        `INSERT INTO app_user (username,jira_name,display_name,app_role,color_idx,active,created_at)
         VALUES (?,?,?,?,?,1,?) ON CONFLICT(username) DO UPDATE SET display_name=excluded.display_name`,
        username, username, display, i === 0 ? 'admin' : 'member', i, t0,
      )
      userIds.set(username!, get<{ id: number }>('SELECT id FROM app_user WHERE username=?', username)!.id)
    })

    // KPI catalog
    KPIS.forEach(([key, label, color], i) => {
      run(
        `INSERT INTO kpi_option (key,label,color,position,created_at,updated_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET label=excluded.label, color=excluded.color`,
        key, label, color, i, t0, t0,
      )
    })
    // label catalog (system labels already seeded in 001)
    const basePos = (get<{ m: number | null }>('SELECT MAX(position) m FROM label_catalog')?.m ?? -1) + 1
    EXTRA_LABELS.forEach(([name, color], i) => {
      run(
        `INSERT INTO label_catalog (name,color,position,created_at,updated_at) VALUES (?,?,?,?,?)
         ON CONFLICT(name) DO NOTHING`,
        name, color, basePos + i, t0, t0,
      )
    })
    // a couple of holidays so the Gantt visibly skips them
    const cal = get<{ id: number }>('SELECT id FROM calendar ORDER BY is_default DESC, id LIMIT 1')!
    for (const [d, label] of [[plus(anchor, 17), 'Company holiday'], [plus(anchor, 32), 'Regional holiday']] as const) {
      run(
        `INSERT INTO calendar_exception (calendar_id,date,working,label) VALUES (?,?,0,?)
         ON CONFLICT(calendar_id,date) DO UPDATE SET label=excluded.label`,
        cal.id, d, label,
      )
    }

    // workbook
    const pipeline = {
      stages: [
        { id: 'to_start', label: 'To start' }, { id: 'in_progress', label: 'In progress' },
        { id: 'done', label: 'Done', is_dev_done: true }, { id: 'testing_pending', label: 'Testing pending' },
        { id: 'testing_done', label: 'Testing done' }, { id: 'automation_done', label: 'Automation done', is_terminal: true },
      ],
      blocked: { mode: 'flag' }, stage_mode: 'derived',
    }
    run(
      `INSERT INTO workbook (name,jira_project_key,jira_board_id,hierarchy_map,pipeline,commit_config,
         done_gate,spawn_rules,position,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,0,?,?)`,
      'Platform', 'PROJ', 1, '{}', JSON.stringify(pipeline),
      JSON.stringify({ mode: 'label', label_name: 'committed', board_requires_commit: true }),
      JSON.stringify({ enabled: true, require_any: [{ id: 'design', label: 'Design doc' }, { id: 'code', label: 'Gerrit change' }] }),
      JSON.stringify({ enabled: true, confirm_mode: 'per_template' }),
      t0, t0,
    )
    const workbookId = get<{ id: number }>('SELECT id FROM workbook ORDER BY id DESC LIMIT 1')!.id

    // field defs
    const fieldIds = new Map<string, number>()
    DEFAULT_FIELDS.forEach(([key, label, kind, levels, width, hidden], i) => {
      run(
        `INSERT INTO field_def (workbook_id,key,label,kind,levels,position,width,hidden,config)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        workbookId, key, label, kind, levels, i, width, hidden,
        key === 'kpi_alignment'
          ? JSON.stringify({ options: KPIS.map(([k, l, c]) => ({ id: k, label: l, color: c })) })
          : key === 'component'
            ? JSON.stringify({ inherit: true, options: COMPONENTS.map((x) => ({ id: x.toLowerCase().replace(/\W+/g, '-'), label: x })) })
            : key === 'subcomponent'
              ? JSON.stringify({ inherit: true, options: SUBCOMPONENTS.map((x) => ({ id: x.toLowerCase().replace(/\W+/g, '-'), label: x })) })
              : '{}',
      )
      fieldIds.set(key!, get<{ id: number }>('SELECT id FROM field_def WHERE workbook_id=? AND key=?', workbookId, key)!.id)
    })

    const BAR_COLORS = ['feat-1', 'feat-2', 'feat-3', 'feat-4', 'feat-5', 'feat-6', 'feat-7', 'feat-8']
    const keyToRowId = new Map<string, number>()
    let featIdx = 0

    SHEETS.forEach((sh, si) => {
      run(
        `INSERT INTO sheet (workbook_id,name,short_code,epic_issue_key,color,position,calendar_id,view_state,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,'{}',?,?)`,
        workbookId, sh.name, sh.code, sh.key, `epic-${(si % 6) + 1}`, si, cal.id, t0, t0,
      )
      const sheetId = get<{ id: number }>('SELECT id FROM sheet ORDER BY id DESC LIMIT 1')!.id

      // The EPIC is a real row (migration 002), so it can carry a predecessor,
      // a duration and its own Gantt bar like any other level.
      run(
        `INSERT INTO row (sheet_id,level,parent_row_id,position,serial,summary,description,issue_key,
           stage,status_name,status_category,duration_unit,schedule_mode,constraint_kind,
           sync_state,created_by,created_at,updated_at)
         VALUES (?,'epic',NULL,0,1,?,?,?,'to_start','to start','new','d','auto','asap',?,?,?,?)`,
        sheetId, sh.name,
        `h3. Goal\n${sh.name}\n\nh3. Scope\nTracked as FEATs below.`,
        sh.key, 'synced', userIds.get(sh.owner) ?? null, t0, t0,
      )
      const epicRowId = get<{ id: number }>('SELECT id FROM row ORDER BY id DESC LIMIT 1')!.id
      // Set Component/Sub-component once on the EPIC; everything under it
      // inherits unless it overrides.
      for (const [key, val] of [['component', sh.component], ['subcomponent', sh.subcomponent]] as const) {
        const fid = fieldIds.get(key)
        if (!fid || !val) continue
        run('INSERT INTO cell (row_id,field_id,value,dirty,updated_at) VALUES (?,?,?,0,?)',
          epicRowId, fid, JSON.stringify({ id: val.toLowerCase().replace(/\W+/g, '-'), value: val }), t0)
      }
      keyToRowId.set(sh.key, epicRowId)
      keyToRowId.set(`${sh.code}:${sh.key}`, epicRowId)

      let parentFeat: number | null = null
      let parentTask: number | null = null
      let serial = 1

      for (const r of sh.rows) {
        serial++
        const parent = r.level === 'feat' ? epicRowId : r.level === 'task' ? parentFeat : parentTask
        let barColor: string | null = null
        if (r.level === 'feat') { barColor = BAR_COLORS[featIdx % BAR_COLORS.length]!; featIdx++ }

        const statusCat = r.stage === 'done' || r.stage === 'testing_done' || r.stage === 'automation_done'
          ? 'done' : r.stage === 'to_start' ? 'new' : 'indeterminate'

        run(
          `INSERT INTO row (sheet_id,level,parent_row_id,position,serial,summary,description,issue_key,
             stage,status_name,status_category,blocked,duration,duration_unit,schedule_mode,constraint_kind,
             constraint_date,computed_start,is_milestone,committed,committed_at,spawn_template_id,
             bar_color,created_by,sync_state,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'d',?,?,?,?,0,?,?,?,?,?,?,?,?)`,
          sheetId, r.level, parent, serial, serial, r.summary,
          r.level === 'feat' ? `h3. Goal\n${r.summary} — see the linked design doc.\n\nh3. Scope\n* Implementation\n* Tests` : null,
          r.key, r.stage, r.stage.replace(/_/g, ' '), statusCat, r.blocked ? 1 : 0,
          r.level === 'feat' ? null : r.dur,
          r.manual ? 'manual' : 'auto',
          r.startAt !== undefined ? 'snet' : 'asap',
          r.startAt !== undefined ? plus(anchor, r.startAt) : null,
          r.startAt !== undefined ? plus(anchor, r.startAt) : null,
          r.committed, r.committed === 1 ? t0 : null, r.spawn ?? null,
          barColor, userIds.get(sh.owner) ?? null, r.key ? 'synced' : 'local', t0, t0,
        )
        const rowId = get<{ id: number }>('SELECT id FROM row ORDER BY id DESC LIMIT 1')!.id
        // index by key when present, and always by a synthetic handle, so a row
        // without an issue key can still be a dependency target
        const handle = r.key ?? `${sh.code}:#${serial}`
        keyToRowId.set(`${sh.code}:${handle}`, rowId)
        keyToRowId.set(handle, rowId)
        if (r.key) { keyToRowId.set(`${sh.code}:${r.key}`, rowId); keyToRowId.set(r.key, rowId) }
        if (r.level === 'feat') { parentFeat = rowId; parentTask = null }
        if (r.level === 'task') parentTask = rowId

        // inherit the FEAT bar colour down the tree (§8.5)
        if (r.level !== 'feat' && parentFeat) {
          const pc = get<{ bar_color: string | null }>('SELECT bar_color FROM row WHERE id=?', parentFeat)?.bar_color
          if (pc) run('UPDATE row SET bar_color=? WHERE id=?', pc, rowId)
        }

        // cells
        const cells: Array<[string, unknown]> = [
          ['priority', r.pri ? { id: r.pri, value: r.pri } : null],
          ['owner', r.owner ? { name: r.owner, displayName: PEOPLE.find((p) => p[0] === r.owner)?.[1] } : null],
          ['reviewer', r.reviewer ? { name: r.reviewer, displayName: PEOPLE.find((p) => p[0] === r.reviewer)?.[1] } : null],
          ['kpi_alignment', r.kpi?.length ? r.kpi.map((k) => ({ id: k, value: KPIS.find((x) => x[0] === k)?.[1] })) : null],
          ['links', r.links ? Array.from({ length: r.links }, (_, i) => ({ type: i === 0 ? 'gerrit' : 'design', url: i === 0 ? `https://gerrit.corp.example.com/c/${4800 + rowId}` : 'https://confluence.corp.example.com/display/PLAT/Design', title: i === 0 ? 'Gerrit change' : 'Design doc' })) : null],
        ]
        for (const [key, value] of cells) {
          if (value == null) continue
          run(
            'INSERT INTO cell (row_id,field_id,value,dirty,updated_at) VALUES (?,?,?,0,?)',
            rowId, fieldIds.get(key)!, JSON.stringify(value), t0,
          )
        }
        for (const name of r.labels ?? []) {
          run('INSERT INTO row_label (row_id,name) VALUES (?,?) ON CONFLICT DO NOTHING', rowId, name)
        }
        if (r.committed === 1) {
          run('INSERT INTO commit_log (row_id,op,sprint_id,stage_at,at) VALUES (?,?,?,?,?)', rowId, 'commit', 23, r.stage, t0)
        }
        // a comment or two, so the comment affordance isn't empty
        if (rowId % 3 === 0) {
          run(
            `INSERT INTO comment (row_id,jira_comment_id,author_name,author_display,body,jira_created_at,post_state,created_at)
             VALUES (?,?,?,?,?,?,'synced',?)`,
            rowId, `demo-${rowId}`, 'pnair', 'P. Nair',
            'Checked against the design doc — the token TTL needs to be 15m, not 60m.', t0 - 86_400_000, t0,
          )
        }
      }
    })

    // dependencies, by row id — never by serial (§5.7)
    for (const sh of SHEETS) {
      for (const r of sh.rows) {
        if (!r.pred) continue
        const succ = keyToRowId.get(r.key ? `${sh.code}:${r.key}` : `${sh.code}:#${sh.rows.indexOf(r) + 1}`)
        const pred = r.pred.includes(':') ? keyToRowId.get(r.pred) : keyToRowId.get(r.pred)
        if (!succ || !pred) continue
        const predSheet = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', pred)!.sheet_id
        const succSheet = get<{ sheet_id: number }>('SELECT sheet_id FROM row WHERE id=?', succ)!.sheet_id
        run(
          `INSERT INTO row_dependency (succ_row_id,pred_row_id,dep_type,lag,lag_unit,cross_sheet,created_at)
           VALUES (?,?,?,?,'d',?,?) ON CONFLICT DO NOTHING`,
          succ, pred, r.predType ?? 'FS', r.lag ?? 0, predSheet !== succSheet ? 1 : 0, t0,
        )
      }
    }

    // spawn ledger entries for the already-spawned pairs (§7.6)
    for (const [src, tpl, created] of [
      ['PROJ-460', 'testing', 'PROJ-501'], ['PROJ-460', 'automation', 'PROJ-502'],
      ['PROJ-701', 'testing', 'PROJ-702'], ['PROJ-701', 'automation', 'PROJ-703'],
    ] as const) {
      const srcRow = keyToRowId.get(src)
      const madeRow = keyToRowId.get(created)
      if (!srcRow) continue
      run(
        `INSERT INTO spawn_record (source_row_id,source_issue_id,template_id,created_row_id,created_issue_key,
           status,trigger_source,created_at) VALUES (?,?,?,?,?,'done','local_transition',?)
         ON CONFLICT DO NOTHING`,
        srcRow, src, tpl, madeRow ?? null, created, t0,
      )
    }

    putSetting('demo_mode', '1')
    putSetting('demo_workbook_id', String(workbookId))
    log.info('demo data seeded', { workbookId })
    return { workbookId }
  })
}

export function registerDemo(app: FastifyInstance) {
  app.post('/api/setup/skip', async () => {
    if (isDemo()) {
      const id = Number(get<{ value: string }>("SELECT value FROM app_setting WHERE key='demo_workbook_id'")?.value ?? 0)
      return { ok: true, alreadySeeded: true, workbookId: id }
    }
    const { workbookId } = seedDemo()
    const res = recompute(workbookId)
    return {
      ok: true, workbookId, demo: true,
      scheduled: res.updated, criticalPath: res.criticalPath.length, cycles: res.cycles.length,
    }
  })

  app.post('/api/demo/reset', async () => {
    tx(() => {
      // Order matters only for readability; FKs cascade from workbook/sheet.
      run('DELETE FROM row_dependency')
      run('DELETE FROM workbook')
      run('DELETE FROM app_user')
      run('DELETE FROM kpi_option')
      run('DELETE FROM calendar_exception')
      run("DELETE FROM label_catalog WHERE is_system = 0")
      run("DELETE FROM app_setting WHERE key IN ('demo_mode','demo_workbook_id')")
    })
    log.info('demo data cleared')
    return { ok: true }
  })

  app.get('/api/demo/state', async () => ({
    demo: isDemo(),
    workbookId: Number(get<{ value: string }>("SELECT value FROM app_setting WHERE key='demo_workbook_id'")?.value ?? 0) || null,
    counts: {
      sheets: get<{ n: number }>('SELECT COUNT(*) n FROM sheet')?.n ?? 0,
      rows: get<{ n: number }>('SELECT COUNT(*) n FROM row WHERE deleted_at IS NULL')?.n ?? 0,
      deps: get<{ n: number }>('SELECT COUNT(*) n FROM row_dependency')?.n ?? 0,
      people: all('SELECT username, display_name FROM app_user ORDER BY color_idx'),
    },
  }))
}

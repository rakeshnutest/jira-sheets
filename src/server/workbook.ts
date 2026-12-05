/**
 * An empty workbook for a connected install. Demo seed is the other way a
 * workbook appears; saving a Jira PAT used to mark setup complete without
 * inserting one, so "New epic" returned 409 "No workbook yet".
 */
import { get, run, tx, now } from './db/index.ts'
import { log } from './log.ts'

const PIPELINE = {
  stages: [
    { id: 'to_start', label: 'To start' }, { id: 'in_progress', label: 'In progress' },
    { id: 'done', label: 'Done', is_dev_done: true }, { id: 'testing_pending', label: 'Testing pending' },
    { id: 'testing_done', label: 'Testing done' }, { id: 'automation_done', label: 'Automation done', is_terminal: true },
  ],
  blocked: { mode: 'flag' }, stage_mode: 'derived',
}

const FIELDS: Array<[string, string, string, string, number, number, string]> = [
  ['summary', 'Summary', 'text', '["feat","task","subtask"]', 300, 0, '{}'],
  ['description', 'Description', 'longtext', '["feat","task","subtask"]', 180, 1, '{}'],
  ['priority', 'Priority', 'select', '["feat","task","subtask"]', 110, 0, '{}'],
  ['owner', 'Owner', 'user', '["epic","feat","task","subtask"]', 130, 0, '{}'],
  ['co_owner', 'Co-owner', 'user', '["epic","feat","task"]', 130, 1, '{}'],
  ['reviewer', 'Reviewer', 'user', '["feat","task"]', 130, 1, '{}'],
  ['component', 'Component', 'select', '["epic","feat","task","subtask"]', 130, 0, '{"inherit":true,"options":[]}'],
  ['subcomponent', 'Sub-component', 'select', '["epic","feat","task","subtask"]', 140, 0, '{"inherit":true,"options":[]}'],
  ['links', 'Links', 'links', '["epic","feat","task","subtask"]', 90, 0, '{}'],
  ['labels', 'Labels', 'labels', '["epic","feat","task","subtask"]', 150, 0, '{}'],
]

/** Return the existing workbook, or create an empty one. Idempotent. */
export function ensureWorkbook(): number {
  const existing = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
  if (existing) return existing.id
  const project = (
    get<{ value: string | null }>("SELECT value FROM app_setting WHERE key='bootstrap_project_key'")?.value || 'PROJ'
  ).trim().toUpperCase()
  const t0 = now()
  tx(() => {
    run(
      `INSERT INTO workbook (name,jira_project_key,hierarchy_map,pipeline,commit_config,
         done_gate,spawn_rules,position,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,0,?,?)`,
      project, project, '{}', JSON.stringify(PIPELINE),
      JSON.stringify({ mode: 'label', label_name: 'committed', board_requires_commit: true }),
      JSON.stringify({ enabled: true, require_any: [{ id: 'design', label: 'Design doc' }, { id: 'code', label: 'Gerrit change' }] }),
      JSON.stringify({ enabled: true, confirm_mode: 'per_template' }),
      t0, t0,
    )
    const id = get<{ id: number }>('SELECT id FROM workbook ORDER BY id DESC LIMIT 1')!.id
    FIELDS.forEach(([key, label, kind, levels, width, hidden, config], i) => {
      run(
        `INSERT INTO field_def (workbook_id,key,label,kind,levels,position,width,hidden,config)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        id, key, label, kind, levels, i, width, hidden, config,
      )
    })
  })
  const id = get<{ id: number }>('SELECT id FROM workbook ORDER BY id DESC LIMIT 1')!.id
  log.info('empty workbook created', { workbookId: id, project })
  return id
}

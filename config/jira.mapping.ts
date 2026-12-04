/**
 * Chia → Jira field mapping — THE integration contract (SPEC §17.7).
 *
 * ONE MAPPING PER ITEM TYPE. EPIC, FEAT, TASK and SUBTASK each carry their own
 * complete rule set, because the same Chia field can land differently per
 * type (a design doc on an EPIC is a PRD comment; a link on a TASK is a code
 * comment) — and because what is MANDATORY differs per type and per company.
 *
 * The push compiler (src/server/jira/compile.ts) reads ONLY this mapping, so
 * wiring a real instance is editing this file — not code. One Chia change may
 * expand to SEVERAL Jira calls: a new task with a link becomes
 * ① POST /issue ② POST /issue/{key}/comment — grouped and ordered in the
 * payload output so replay order is never ambiguous.
 *
 * Target kinds:
 *   field        → native key in the create/update `fields{}`   (summary, duedate, labels…)
 *   namefield    → `{ name: <value> }` wrapper                  (assignee, priority on DC)
 *   customfield  → a customfield_* id — use __TODO_*__ until `jira:doctor` fills it
 *   label        → folded into the labels array (template optional, {value})
 *   comment      → a SEPARATE  POST /issue/{key}/comment  call (template: {url} {title} {type} {value})
 *   transition   → a SEPARATE  POST /issue/{key}/transitions  call
 *   issuelink    → a SEPARATE  POST /issueLink  call (linkType names it)
 *   skip         → stays local to Chia, with the reason recorded in the payload report
 *
 * Within one type's list, rules are matched top-down: first rule whose `chia`
 * key (and `linkType`, for links) matches, wins — so put specific link rules
 * above the generic one.
 *
 * `required: true` marks a field MANDATORY AT CREATION for that type — Chia
 * refuses to save the row while it is empty (400 missing_required). This
 * differs company to company: defaults are lenient (only summary); tighten
 * here per type, or at runtime via PUT /api/admin/required-fields (the
 * runtime override wins per level). Inheritable fields (component,
 * sub-component) count as satisfied when the EPIC provides them.
 *
 * Example — make priority + owner mandatory for tasks only:
 *   task: [
 *     { chia: 'priority', to: { kind: 'namefield', id: 'priority' }, required: true },
 *     { chia: 'owner',    to: { kind: 'namefield', id: 'assignee' }, required: true },
 *     …
 *   ]
 */
import type { MappingRule } from '../src/server/jira/compile.ts'

export const MAPPING_BY_LEVEL: Record<'epic' | 'feat' | 'task' | 'subtask', MappingRule[]> = {

  /* ============================ EPIC ============================
   * One sheet = one EPIC. Design docs live here; no duration (rolls up). */
  epic: [
    { chia: 'summary', to: { kind: 'field', id: 'summary' }, required: true },
    { chia: 'description', to: { kind: 'field', id: 'description' } },
    { chia: 'owner', to: { kind: 'namefield', id: 'assignee' }, note: 'Main owner — DC uses name, not accountId' },
    { chia: 'co_owner', to: { kind: 'comment', template: 'Co-owner: {value}' }, note: 'no native Jira field' },
    { chia: 'component', to: { kind: 'field', id: 'components' }, note: 'connect-time default is stamped here; children inherit' },
    { chia: 'subcomponent', to: { kind: 'label', template: 'sub-{value}' } },
    { chia: 'labels', to: { kind: 'field', id: 'labels' } },
    {
      chia: 'links', linkType: 'design',
      to: { kind: 'comment', template: 'Design doc / PRD: {url}' },
      note: 'Epic design docs have no Jira home → PRD comment on the epic. Swap to {kind:"customfield", id:"__TODO_CF_PRD_LINK__"} if the instance has a PRD field.',
    },
    { chia: 'links', to: { kind: 'comment', template: '{type}: {url} — {title}' } },
    { chia: 'end', to: { kind: 'field', id: 'duedate' }, note: 'rolled up from children' },
    { chia: 'start', to: { kind: 'customfield', id: '__TODO_CF_START_DATE__' } },
    { chia: 'duration', to: { kind: 'skip', reason: 'EPIC span is derived from its children' } },
    { chia: 'predecessors', to: { kind: 'skip', reason: 'cross-epic sequencing stays in Chia' } },
    { chia: 'stage', to: { kind: 'transition' } },
    { chia: 'commit', to: { kind: 'skip', reason: 'tri-state commit is a Chia planning concept' } },
    { chia: 'comments', to: { kind: 'comment', template: '{value}' } },
    { chia: 'pinned', to: { kind: 'skip', reason: 'board curation, not issue data' } },
  ],

  /* ============================ FEAT ============================
   * A real Jira issue type (Feature/Story). No duration — rolls up. */
  feat: [
    { chia: 'summary', to: { kind: 'field', id: 'summary' }, required: true },
    { chia: 'description', to: { kind: 'field', id: 'description' } },
    { chia: 'owner', to: { kind: 'namefield', id: 'assignee' } },
    { chia: 'co_owner', to: { kind: 'comment', template: 'Co-owner: {value}' } },
    { chia: 'priority', to: { kind: 'namefield', id: 'priority' } },
    { chia: 'component', to: { kind: 'field', id: 'components' } },
    { chia: 'subcomponent', to: { kind: 'label', template: 'sub-{value}' } },
    { chia: 'kpi_alignment', to: { kind: 'label', template: 'kpi-{value}' } },
    { chia: 'labels', to: { kind: 'field', id: 'labels' } },
    { chia: 'links', to: { kind: 'comment', template: '{type}: {url} — {title}' } },
    { chia: 'end', to: { kind: 'field', id: 'duedate' }, note: 'rolled up from children' },
    { chia: 'start', to: { kind: 'customfield', id: '__TODO_CF_START_DATE__' } },
    { chia: 'duration', to: { kind: 'skip', reason: 'FEAT span is derived from its children' } },
    { chia: 'predecessors', to: { kind: 'skip', reason: 'Jira links cannot express SS/FF/SF or lag — flip to {kind:"issuelink", linkType:"__TODO_LINKTYPE_BLOCKS__"} to mirror the plain Blocks part' } },
    { chia: 'stage', to: { kind: 'transition' } },
    { chia: 'commit', to: { kind: 'skip', reason: 'tri-state commit is a Chia planning concept' } },
    { chia: 'comments', to: { kind: 'comment', template: '{value}' } },
    { chia: 'pinned', to: { kind: 'skip', reason: 'board curation, not issue data' } },
  ],

  /* ============================ TASK ============================
   * The workhorse. Links are close-gate evidence → comments. */
  task: [
    { chia: 'summary', to: { kind: 'field', id: 'summary' }, required: true },
    { chia: 'description', to: { kind: 'field', id: 'description' } },
    { chia: 'owner', to: { kind: 'namefield', id: 'assignee' } },
    { chia: 'co_owner', to: { kind: 'comment', template: 'Co-owner: {value}' } },
    { chia: 'reviewer', to: { kind: 'customfield', id: '__TODO_CF_REVIEWER__' } },
    { chia: 'priority', to: { kind: 'namefield', id: 'priority' } },
    { chia: 'component', to: { kind: 'field', id: 'components' }, note: 'inherited from the epic when blank' },
    { chia: 'subcomponent', to: { kind: 'label', template: 'sub-{value}' } },
    { chia: 'kpi_alignment', to: { kind: 'label', template: 'kpi-{value}' } },
    { chia: 'labels', to: { kind: 'field', id: 'labels' } },
    { chia: 'links', to: { kind: 'comment', template: '{type}: {url} — {title}' }, note: 'gerrit/commit/PR/design evidence lands as comments' },
    { chia: 'end', to: { kind: 'field', id: 'duedate' } },
    { chia: 'start', to: { kind: 'customfield', id: '__TODO_CF_START_DATE__' } },
    { chia: 'duration', to: { kind: 'skip', reason: 'derived from start/end working-day math — Jira has no duration' } },
    { chia: 'predecessors', to: { kind: 'skip', reason: 'Jira links cannot express SS/FF/SF or lag — flip to {kind:"issuelink", linkType:"__TODO_LINKTYPE_BLOCKS__"} to mirror the plain Blocks part' } },
    { chia: 'stage', to: { kind: 'transition' } },
    { chia: 'commit', to: { kind: 'skip', reason: 'tri-state commit is a Chia planning concept; the "committed" label already rides along in labels' } },
    { chia: 'comments', to: { kind: 'comment', template: '{value}' } },
    { chia: 'pinned', to: { kind: 'skip', reason: 'board curation, not issue data' } },
  ],

  /* =========================== SUBTASK ===========================
   * Same as task; parentage is the Jira sub-task parent, set at create. */
  subtask: [
    { chia: 'summary', to: { kind: 'field', id: 'summary' }, required: true },
    { chia: 'description', to: { kind: 'field', id: 'description' } },
    { chia: 'owner', to: { kind: 'namefield', id: 'assignee' } },
    { chia: 'priority', to: { kind: 'namefield', id: 'priority' } },
    { chia: 'component', to: { kind: 'field', id: 'components' } },
    { chia: 'subcomponent', to: { kind: 'label', template: 'sub-{value}' } },
    { chia: 'labels', to: { kind: 'field', id: 'labels' } },
    { chia: 'links', to: { kind: 'comment', template: '{type}: {url} — {title}' } },
    { chia: 'end', to: { kind: 'field', id: 'duedate' } },
    { chia: 'start', to: { kind: 'customfield', id: '__TODO_CF_START_DATE__' } },
    { chia: 'duration', to: { kind: 'skip', reason: 'derived from start/end working-day math' } },
    { chia: 'predecessors', to: { kind: 'skip', reason: 'Jira links cannot express SS/FF/SF or lag' } },
    { chia: 'stage', to: { kind: 'transition' } },
    { chia: 'commit', to: { kind: 'skip', reason: 'tri-state commit is a Chia planning concept' } },
    { chia: 'comments', to: { kind: 'comment', template: '{value}' } },
    { chia: 'pinned', to: { kind: 'skip', reason: 'board curation, not issue data' } },
  ],
}

/**
 * Flat view for the compiler and the required-field machinery: each rule is
 * stamped with its level. Rule order inside a level is preserved (first match
 * wins there); the per-level structure above is the editing surface.
 */
export const MAPPING: MappingRule[] = Object.entries(MAPPING_BY_LEVEL)
  .flatMap(([level, rules]) => rules.map((r) => ({ ...r, levels: [level] })))

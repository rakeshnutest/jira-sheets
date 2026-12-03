/**
 * Schema discovery — SPEC §6.3.
 *
 * Special fields are matched on `schema.custom`, never on a hardcoded
 * customfield id, because those differ per instance. This is what makes
 * `jira:doctor --write` able to resolve most of §14 for you.
 */
import { jira, type JiraField, type IssueType, type Status } from './client.ts'
import { run, now } from '../db/index.ts'

export const SPECIAL = {
  epicLink: 'com.pyxis.greenhopper.jira:gh-epic-link',
  epicName: 'com.pyxis.greenhopper.jira:gh-epic-label',
  sprint: 'com.pyxis.greenhopper.jira:gh-sprint',
  epicStatus: 'com.pyxis.greenhopper.jira:gh-epic-status',
} as const

export type Detected = {
  fields: JiraField[]
  specialFields: {
    epicLink: string | null
    epicName: string | null
    sprint: string | null
    flagged: string | null
    storyPoints: string | null
  }
  customFieldGuesses: Record<string, { id: string; name: string } | null>
  issueTypes: IssueType[]
  issueTypeGuesses: Record<string, { id: string; name: string } | null>
  statuses: Array<{ id: string; name: string; category: string }>
  statusGuesses: { toStart: string[]; inProgress: string[]; done: string[] }
  linkTypes: Array<{ id: string; name: string }>
  linkTypeGuesses: Record<string, string | null>
  boards: Array<{ id: number; name: string; type: string }>
}

const byCustom = (fields: JiraField[], custom: string) =>
  fields.find((f) => f.schema?.custom === custom)?.id ?? null

const byName = (fields: JiraField[], ...names: string[]) => {
  const want = names.map((n) => n.toLowerCase())
  const f = fields.find((x) => want.includes(x.name.trim().toLowerCase()))
  return f ? { id: f.id, name: f.name } : null
}

/** Fuzzy match for the §5.4 default columns: exact name, then contains. */
function guessField(fields: JiraField[], candidates: string[], wantType?: string) {
  const exact = byName(fields, ...candidates)
  if (exact) return exact
  const lc = candidates.map((c) => c.toLowerCase())
  const f = fields.find(
    (x) =>
      x.custom &&
      lc.some((c) => x.name.toLowerCase().includes(c)) &&
      (!wantType || x.schema?.type === wantType),
  )
  return f ? { id: f.id, name: f.name } : null
}

function guessIssueType(types: IssueType[], candidates: string[], wantSubtask = false) {
  for (const c of candidates) {
    const t = types.find((x) => x.name.trim().toLowerCase() === c.toLowerCase() && x.subtask === wantSubtask)
    if (t) return { id: t.id, name: t.name }
  }
  const t = types.find((x) => x.subtask === wantSubtask && candidates.some((c) => x.name.toLowerCase().includes(c.toLowerCase())))
  return t ? { id: t.id, name: t.name } : null
}

export async function discover(projectKey?: string): Promise<Detected> {
  const [fields, issueTypes, linkTypesRes] = await Promise.all([
    jira.fields(),
    jira.issueTypes(),
    jira.linkTypes().catch(() => ({ issueLinkTypes: [] })),
  ])

  for (const f of fields) {
    run(
      `INSERT INTO jira_field_cache (field_id,name,custom,schema,fetched_at) VALUES (?,?,?,?,?)
       ON CONFLICT(field_id) DO UPDATE SET name=excluded.name, custom=excluded.custom,
         schema=excluded.schema, fetched_at=excluded.fetched_at`,
      f.id, f.name, f.custom ? 1 : 0, JSON.stringify(f.schema ?? {}), now(),
    )
  }

  const statuses: Detected['statuses'] = []
  const statusGuesses = { toStart: [] as string[], inProgress: [] as string[], done: [] as string[] }
  if (projectKey) {
    try {
      const perType = await jira.projectStatuses(projectKey)
      const seen = new Set<string>()
      for (const t of perType) {
        for (const s of t.statuses) {
          if (seen.has(s.id)) continue
          seen.add(s.id)
          const cat = s.statusCategory?.key ?? 'undefined'
          statuses.push({ id: s.id, name: s.name, category: cat })
          run(
            `INSERT INTO jira_status_cache (id,name,category,fetched_at) VALUES (?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, category=excluded.category, fetched_at=excluded.fetched_at`,
            s.id, s.name, cat, now(),
          )
          // §7.1: new → to_start, indeterminate → in_progress, done → done
          if (cat === 'new') statusGuesses.toStart.push(s.id)
          else if (cat === 'indeterminate') statusGuesses.inProgress.push(s.id)
          else if (cat === 'done') statusGuesses.done.push(s.id)
        }
      }
    } catch { /* project may not be readable by this token; leave statuses empty */ }
  }

  const boards = projectKey
    ? await jira.boards(projectKey).then((r) => r.values ?? []).catch(() => [])
    : []

  const linkTypes = (linkTypesRes.issueLinkTypes ?? []).map((l) => ({ id: l.id, name: l.name }))
  const findLink = (...names: string[]) => {
    const lc = names.map((n) => n.toLowerCase())
    return linkTypes.find((l) => lc.includes(l.name.toLowerCase()))?.name ?? null
  }

  return {
    fields,
    specialFields: {
      epicLink: byCustom(fields, SPECIAL.epicLink),
      epicName: byCustom(fields, SPECIAL.epicName),
      sprint: byCustom(fields, SPECIAL.sprint),
      flagged: byName(fields, 'Flagged', 'Impediment')?.id ?? null,
      storyPoints: byName(fields, 'Story Points', 'Story point estimate')?.id ?? null,
    },
    customFieldGuesses: {
      coOwner: guessField(fields, ['Co-owner', 'Co owner', 'Coowner', 'Secondary owner']),
      reviewer: guessField(fields, ['Reviewer', 'Code reviewer', 'Peer reviewer']),
      startDate: guessField(fields, ['Start date', 'Start Date', 'Planned start'], 'date'),
      endDate: guessField(fields, ['End date', 'End Date', 'Target date', 'Target end'], 'date'),
      designDoc: guessField(fields, ['Design doc', 'Design document', 'Design link']),
      kpi: guessField(fields, ['KPI', 'KPI alignment', 'OKR', 'Objective']),
      commit: guessField(fields, ['Committed', 'Commit', 'Commitment']),
    },
    issueTypes,
    issueTypeGuesses: {
      epic: guessIssueType(issueTypes, ['Epic']),
      feat: guessIssueType(issueTypes, ['Feature', 'Story']),
      task: guessIssueType(issueTypes, ['Task']),
      subtask: guessIssueType(issueTypes, ['Sub-task', 'Subtask', 'Sub task'], true),
      testing: guessIssueType(issueTypes, ['Test', 'Testing', 'QA', 'Task']),
      automation: guessIssueType(issueTypes, ['Automation', 'Task']),
    },
    statuses,
    statusGuesses,
    linkTypes,
    linkTypeGuesses: {
      testedBy: findLink('Tested By', 'Tests', 'Relates'),
      relates: findLink('Relates', 'Related'),
      blocks: findLink('Blocks', 'Blocker', 'Dependency', 'Depends'),
    },
    boards,
  }
}

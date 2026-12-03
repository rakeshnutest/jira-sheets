/**
 * JiraSheets — instance configuration.   SPEC §14
 *
 * EVERY __TODO_*__ below must be replaced before the feature that uses it works.
 *   1.  grep -rn '__TODO_' config/        ← the complete checklist
 *   2.  npm run jira:doctor               ← validates each against the live instance,
 *                                            and prints candidates for what it can't guess
 *   3.  npm run jira:doctor -- --write    ← writes back everything auto-detectable
 *
 * Values set in the admin dashboard (§8.8) are stored in SQLite and OVERRIDE this file.
 * This file is the reproducible bootstrap; the database is the source of truth once set.
 */

/** A placeholder is deliberately not assignable to a resolved id — see resolve(). */
export type Todo = `__TODO_${string}__`
export type Resolved<T> = Exclude<T, Todo>

export const JIRA_INSTANCE = {
  baseUrl: '__TODO_BASE_URL__' as string | Todo, // https://jira.corp.example.com
  projectKey: '__TODO_PROJECT_KEY__' as string | Todo, // PROJ
  boardId: '__TODO_BOARD_ID__' as string | Todo, // numeric, from /rest/agile/1.0/board

  /** Issue types — numeric ids, NOT names. doctor prints the full list. */
  issueTypes: {
    epic: '__TODO_ISSUETYPE_EPIC__',
    feat: '__TODO_ISSUETYPE_FEAT__', // "Feature" or "Story"
    task: '__TODO_ISSUETYPE_TASK__',
    subtask: '__TODO_ISSUETYPE_SUBTASK__', // must report subtask: true
    testing: '__TODO_ISSUETYPE_TESTING__', // §7.6 spawn
    automation: '__TODO_ISSUETYPE_AUTOMATION__', // §7.6 spawn
  },

  /** Greenhopper fields. doctor auto-detects all of these by schema.custom (§6.3) —
   *  leave them alone and run `jira:doctor -- --write`. */
  specialFields: {
    epicLink: '__TODO_CF_EPIC_LINK__', // gh-epic-link
    epicName: '__TODO_CF_EPIC_NAME__', // gh-epic-label
    sprint: '__TODO_CF_SPRINT__', // gh-sprint
    flagged: '__TODO_CF_FLAGGED__', // Blocked flag (§7.1)
    storyPoints: '__TODO_CF_STORY_POINTS__',
  },

  /** Your own custom fields. Set to null to keep the column local-only. */
  customFields: {
    coOwner: '__TODO_CF_CO_OWNER__' as string | Todo | null,
    reviewer: '__TODO_CF_REVIEWER__' as string | Todo | null,
    startDate: '__TODO_CF_START_DATE__' as string | Todo | null,
    endDate: '__TODO_CF_END_DATE__' as string | Todo | null, // null → falls back to duedate
    designDoc: '__TODO_CF_DESIGN_DOC__' as string | Todo | null,
    kpi: '__TODO_CF_KPI__' as string | Todo | null, // §5.6
    commit: '__TODO_CF_COMMIT__' as string | Todo | null, // §7.5 uses a label by default
  },

  /** Status ids per pipeline stage (§7.1).
   *  In stage_mode 'derived' (the default) only the first three are required. */
  statuses: {
    toStart: ['__TODO_STATUS_TO_START__'],
    inProgress: ['__TODO_STATUS_IN_PROGRESS__'],
    done: ['__TODO_STATUS_DONE__'],
    testingPending: ['__TODO_STATUS_TEST_PENDING__'], // stage_mode 'status' only
    testingDone: ['__TODO_STATUS_TEST_DONE__'], // stage_mode 'status' only
    automationDone: ['__TODO_STATUS_AUTOMATION_DONE__'], // stage_mode 'status' only
  },
  stageMode: 'derived' as 'derived' | 'status',

  /** Issue link type NAMES, exactly as /rest/api/2/issueLinkType reports them. */
  linkTypes: {
    testedBy: '__TODO_LINKTYPE_TESTED_BY__', // often "Tested By" or "Relates"
    relates: '__TODO_LINKTYPE_RELATES__',
    blocks: '__TODO_LINKTYPE_BLOCKS__', // §7.8 dependency mirroring
  },

  /** Close gate (§7.4) */
  gerritBaseUrl: '__TODO_GERRIT_BASE_URL__' as string | Todo,
  designDocHosts: ['__TODO_DESIGN_DOC_HOST__'],

  /** KPI seed list (§5.6). Editable in the admin dashboard afterwards. */
  kpiOptions: '__TODO_KPI_OPTIONS__' as string | Todo | Array<{ key: string; label: string; color: string }>,

  /** Working calendar (§7.8, §8.8). Weekends are non-working by default. */
  workingDays: [1, 2, 3, 4, 5], // ISO weekdays
  holidays: '__TODO_HOLIDAYS__' as string | Todo | string[], // or import .ics in the UI

  /** Scheduling dependency mirroring to Jira (§7.8) — lossy, off by default */
  mirrorDependenciesToJira: false,
}

const TODO_RE = /^__TODO_[A-Z0-9_]+__$/

export function isTodo(v: unknown): v is Todo {
  return typeof v === 'string' && TODO_RE.test(v)
}

/** Every unresolved placeholder, as dotted paths. §15 install prints this count. */
export function unresolved(obj: unknown = JIRA_INSTANCE, path = ''): string[] {
  const out: string[] = []
  if (isTodo(obj)) return [path]
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => out.push(...unresolved(v, `${path}[${i}]`)))
    return out
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      out.push(...unresolved(v, path ? `${path}.${k}` : k))
    }
  }
  return out
}

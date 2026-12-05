/**
 * The Chia MCP tool registry + JSON-RPC dispatcher, shared by both transports:
 *   - stdio   (src/mcp/server.ts — `npm run mcp`)
 *   - HTTP    (POST /mcp inside the app — src/server/routes/mcp.ts)
 *
 * Every tool is a thin wrapper over the HTTP API in docs/API.md, invoked
 * through an injected `call` so the stdio server can use fetch while the
 * in-process endpoint uses Fastify's inject (no network hop).
 *
 * Rows and sheets can be addressed by **Jira key** everywhere: every tool
 * that takes a rowId also takes `key` (an issue key like PROJ-460), and
 * every sheet parameter also accepts an epic key, sheet short code or sheet
 * name — resolved through GET /api/resolve. Ids never have to leave the app.
 *
 * Deliberately absent: admin mutations (KPIs, label catalog, people, fields,
 * calendars, token rotation). Those live behind the admin session — the one
 * enforced auth boundary in the app — and the MCP surface is unauthenticated
 * like the rest of it. Catalog reads are available via list_sheets.
 */

export type Call = (method: string, path: string, body?: unknown) => Promise<unknown>

export type Tool = {
  description: string
  inputSchema: Record<string, unknown>
  run: (a: Record<string, unknown>) => Promise<unknown>
}

const obj = (props: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'object', properties: props, required, additionalProperties: false })
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra })
const num = (description: string) => ({ type: 'number', description })
const bool = (description: string) => ({ type: 'boolean', description })

/** Row reference: internal id or Jira issue key — one of the two is required. */
const rowRef = {
  rowId: num('Row id (alternative to key)'),
  key: str('Jira issue key, e.g. PROJ-460 (alternative to rowId)'),
}
/** Sheet reference: internal id, or epic issue key / sheet short code / sheet name. */
const sheetRef = {
  sheetId: num('Sheet id (alternative to key)'),
  key: str('Epic issue key (PROJ-450), sheet short code (UA) or sheet name (alternative to sheetId)'),
}

const qs = (pairs: Record<string, unknown>) => {
  const p = Object.entries(pairs).filter(([, v]) => v !== undefined && v !== null && v !== '')
  return p.length ? '?' + p.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&') : ''
}

type Resolved = { kind: 'row' | 'sheet'; rowId: number | null; sheetId: number; level: string; summary: string; issueKey: string | null }

export function buildTools(call: Call): Record<string, Tool> {
  const resolve = (key: unknown) =>
    call('GET', `/api/resolve?key=${encodeURIComponent(String(key))}`) as Promise<Resolved>

  /** Row id from {rowId | key}; `field`/`keyField` support alternate names (succRowId/succKey…). */
  const rowId = async (a: Record<string, unknown>, field = 'rowId', keyField = 'key'): Promise<number> => {
    if (a[field] != null) return Number(a[field])
    if (a[keyField]) {
      const r = await resolve(a[keyField])
      if (r.rowId == null) throw new Error(`"${a[keyField]}" resolves to a sheet with no epic row`)
      return r.rowId
    }
    throw new Error(`Give ${field}, or ${keyField} (a Jira issue key like PROJ-460)`)
  }

  const sheetId = async (a: Record<string, unknown>): Promise<number> => {
    if (a['sheetId'] != null) return Number(a['sheetId'])
    if (a['key']) return (await resolve(a['key'])).sheetId
    throw new Error('Give sheetId, or key (an epic issue key, sheet short code or sheet name)')
  }

  return {
    /* ---------- discover ---------- */
    resolve_key: {
      description: 'Resolve a Jira issue key (PROJ-460), sheet short code (UA) or sheet/epic name to its row/sheet ids, level and summary. Case-insensitive. Other tools accept keys directly, so this is mainly for checking what a key points at.',
      inputSchema: obj({ key: str('Issue key, sheet short code or sheet name') }, ['key']),
      run: (a) => resolve(a['key']),
    },
    list_sheets: {
      description: 'List every sheet (one sheet = one EPIC) plus the stage pipeline, people, label catalog, KPIs, custom fields and the nesting rules. Start here.',
      inputSchema: obj({}),
      run: () => call('GET', '/api/app/bootstrap'),
    },
    get_rows: {
      description: 'Full hydrated row tree of one sheet: levels, stages, tri-state commit, dates, predecessors (the driving one flagged), labels, comment status, overdue flags, inherited component values.',
      inputSchema: obj(sheetRef),
      run: async (a) => call('GET', `/api/sheets/${await sheetId(a)}/rows`),
    },
    get_close_gate: {
      description: 'Check whether a row may be marked Done: needs one code link (gerrit/commit/pr) or a design link. Returns each rule’s pass/fail.',
      inputSchema: obj(rowRef),
      run: async (a) => call('GET', `/api/rows/${await rowId(a)}/close-gate`),
    },
    get_predecessor_candidates: {
      description: 'Rows a given row may depend on, grouped (same FEAT / same EPIC / other epics). Ancestors and descendants are pre-excluded.',
      inputSchema: obj(rowRef),
      run: async (a) => call('GET', `/api/rows/${await rowId(a)}/predecessor-candidates`),
    },

    /* ---------- sheets ---------- */
    create_sheet: {
      description: 'Create a sheet (a new EPIC). It is born with its EPIC row and inherits the configured component/sub-component.',
      inputSchema: obj({
        name: str('Epic name'),
        epicKey: str('Existing Jira epic key to attach (optional)'),
        fields: { type: 'object', description: 'Creation-time column values, e.g. {"priority":"High","owner":{"name":"asharma"}}. Fields marked required for this level MUST be here or the save is refused (see get_required_fields)', additionalProperties: true },
      }, ['name']),
      run: (a) => call('POST', '/api/sheets', { name: a['name'], epicKey: a['epicKey'], fields: a['fields'] }),
    },
    rename_sheet: {
      description: 'Rename a sheet (the epic keeps its rows, serials and colors).',
      inputSchema: obj({ ...sheetRef, name: str('New name') }, ['name']),
      run: async (a) => call('PATCH', `/api/sheets/${await sheetId(a)}`, { name: a['name'] }),
    },
    delete_sheet: {
      description: 'Archive a sheet and everything in it.',
      inputSchema: obj(sheetRef),
      run: async (a) => call('DELETE', `/api/sheets/${await sheetId(a)}`),
    },

    /* ---------- rows ---------- */
    create_row: {
      description: 'Create a row. Nesting law (server-enforced): EPIC→FEAT only, FEAT→TASK/SUBTASK, TASK→SUBTASK. FEATs take no duration (they roll up from children). Parent can be given as parentRowId or parentKey (Jira issue key); sheet as sheetId or key.',
      inputSchema: obj({
        ...sheetRef,
        level: str('Row level', { enum: ['feat', 'task', 'subtask'] }),
        parentRowId: num('Parent row id (alternative to parentKey)'),
        parentKey: str('Parent Jira issue key, e.g. the FEAT’s key (alternative to parentRowId)'),
        summary: str('Row summary'),
        description: str('Optional description'),
        duration: num('Working days (tasks/subtasks only; default 5)'),
        fields: { type: 'object', description: 'Creation-time column values, e.g. {"priority":"High","owner":{"name":"asharma"}}. Fields marked required for this level MUST be here or the save is refused (see get_required_fields)', additionalProperties: true },
      }, ['level', 'summary']),
      run: async (a) => {
        // Sheet is derivable from the parent key when not given explicitly.
        const sid = (a['sheetId'] != null || a['key']) ? await sheetId(a)
          : a['parentKey'] ? (await resolve(a['parentKey'])).sheetId
          : await sheetId(a) // throws with the helpful message
        return call('POST', '/api/rows', {
          sheetId: sid,
          level: a['level'],
          parentRowId: await rowId(a, 'parentRowId', 'parentKey'),
          summary: a['summary'], description: a['description'], duration: a['duration'],
          fields: a['fields'],
        })
      },
    },
    delete_row: {
      description: 'Soft-delete a row (restorable in the database).',
      inputSchema: obj(rowRef),
      run: async (a) => call('DELETE', `/api/rows/${await rowId(a)}`),
    },
    update_text: {
      description: 'Update a row’s summary and/or description.',
      inputSchema: obj({ ...rowRef, summary: str('New summary'), description: str('New description') }),
      run: async (a) => call('POST', `/api/rows/${await rowId(a)}/text`, { summary: a['summary'], description: a['description'] }),
    },
    update_cell: {
      description: 'Set any column value on a row (priority, owner, component, KPI, custom fields…). null clears the cell so sheet/epic-level inheritance resumes.',
      inputSchema: obj({
        ...rowRef,
        fieldKey: str('Field key, e.g. priority, owner, co_owner, reviewer, component, subcomponent, kpi_alignment, or a custom field key'),
        value: { description: 'New value; null to clear (inheritance resumes)' },
      }, ['fieldKey']),
      run: async (a) => call('PATCH', '/api/cells', { rowId: await rowId(a), key: a['fieldKey'], value: a['value'] ?? null }),
    },
    set_stage: {
      description: 'Move a row through the pipeline (to_start → in_progress → done → testing_pending → testing_done → automation_done). "done" is close-gated (add_link first) and returns a spawn offer for Testing/Automation follow-ups.',
      inputSchema: obj({
        ...rowRef,
        stage: str('Target stage', { enum: ['to_start', 'in_progress', 'done', 'testing_pending', 'testing_done', 'automation_done'] }),
        override: bool('Bypass the close gate (explicit override)'),
      }, ['stage']),
      run: async (a) => call('POST', `/api/rows/${await rowId(a)}/stage`, { stage: a['stage'], override: a['override'] }),
    },
    set_commit: {
      description: 'Tri-state commit: committed (reaches the kanban board), deferred, or blank (undecided). Only committed rows appear on the kanban.',
      inputSchema: obj({
        ...rowRef,
        state: str('Commit state', { enum: ['committed', 'deferred', 'blank'] }),
      }, ['state']),
      run: async (a) => call('POST', `/api/rows/${await rowId(a)}/commit`,
        { committed: a['state'] === 'committed' ? true : a['state'] === 'deferred' ? false : null }),
    },
    set_blocked: {
      description: 'Mark/unmark a row blocked (red state everywhere it appears).',
      inputSchema: obj({ ...rowRef, blocked: bool('true to block') }, ['blocked']),
      run: async (a) => call('POST', `/api/rows/${await rowId(a)}/blocked`, { blocked: a['blocked'] }),
    },
    pin_row: {
      description: 'Pin/unpin a card. Pinned cards float and populate the Pinned board regardless of commit state.',
      inputSchema: obj({ ...rowRef, pinned: bool('true to pin') }, ['pinned']),
      run: async (a) => call('POST', `/api/rows/${await rowId(a)}/pin`, { pinned: a['pinned'] }),
    },
    set_labels: {
      description: 'Add/remove labels on a row. Labels must exist in the admin catalog (e.g. JAN-2027); offenders are reported in `rejected`, not applied.',
      inputSchema: obj({
        ...rowRef,
        add: { type: 'array', items: { type: 'string' }, description: 'Labels to add' },
        remove: { type: 'array', items: { type: 'string' }, description: 'Labels to remove' },
      }),
      run: async (a) => call('PATCH', `/api/rows/${await rowId(a)}/labels`, { add: a['add'] ?? [], remove: a['remove'] ?? [] }),
    },
    add_link: {
      description: 'Attach evidence to a row — the Done close gate needs a gerrit/commit/pr or design link.',
      inputSchema: obj({
        ...rowRef,
        type: str('Link type', { enum: ['gerrit', 'commit', 'pr', 'design', 'other'] }),
        url: str('http(s) URL'),
        title: str('Optional title'),
      }, ['type', 'url']),
      run: async (a) => call('POST', `/api/rows/${await rowId(a)}/links`, { type: a['type'], url: a['url'], title: a['title'] }),
    },
    spawn_followups: {
      description: 'Create the Testing and/or Automation follow-up tickets for a Done row. Idempotent — the spawn ledger reports duplicates as skipped.',
      inputSchema: obj({
        ...rowRef,
        testingSummary: str('Summary for the Testing ticket (omit to skip it)'),
        automationSummary: str('Summary for the Automation ticket (omit to skip it)'),
      }),
      run: async (a) => {
        const templates: unknown[] = []
        if (a['testingSummary']) templates.push({ id: 'testing', summary: a['testingSummary'] })
        if (a['automationSummary']) templates.push({ id: 'automation', summary: a['automationSummary'] })
        if (!templates.length) throw new Error('Give testingSummary and/or automationSummary')
        return call('POST', `/api/rows/${await rowId(a)}/spawn`, { templates })
      },
    },
    skip_followups: {
      description: 'Record that Testing/Automation follow-ups are deliberately not wanted for a row, so the offer stops reappearing.',
      inputSchema: obj({
        ...rowRef,
        templates: { type: 'array', items: { type: 'string', enum: ['testing', 'automation'] }, description: 'Which to skip' },
      }, ['templates']),
      run: async (a) => call('POST', `/api/rows/${await rowId(a)}/spawn-skip`, { templates: a['templates'] }),
    },

    /* ---------- comments / standup ---------- */
    add_comment: {
      description: 'Comment on a row. Always authored as the Jira service-token account (Jira DC attributes REST calls to the PAT user).',
      inputSchema: obj({ ...rowRef, body: str('Comment text') }, ['body']),
      run: async (a) => call('POST', `/api/rows/${await rowId(a)}/comments`, { body: a['body'] }),
    },
    get_comments: {
      description: 'Read a row’s comments, newest first.',
      inputSchema: obj(rowRef),
      run: async (a) => call('GET', `/api/rows/${await rowId(a)}/comments`),
    },
    clear_comment_status: {
      description: 'Standup tick: mark existing comments "seen" (never deletes — rows commented afterwards show as updated). One sheet (sheetId or key), or every sheet when both are omitted.',
      inputSchema: obj(sheetRef),
      run: async (a) => (a['sheetId'] != null || a['key'])
        ? call('POST', `/api/sheets/${await sheetId(a)}/comments/clear-status`)
        : call('POST', '/api/comments/clear-status'),
    },

    /* ---------- scheduling ---------- */
    set_schedule: {
      description: 'Edit dates. Inclusive working-day math (Mon + 5d = Fri); setting end with start derives duration; weekends/holidays are skipped automatically.',
      inputSchema: obj({
        ...rowRef,
        start: str('YYYY-MM-DD'),
        end: str('YYYY-MM-DD'),
        duration: num('Working days'),
      }),
      run: async (a) => call('PATCH', `/api/rows/${await rowId(a)}/schedule`,
        { start: a['start'], end: a['end'], duration: a['duration'] }),
    },
    add_dependency: {
      description: 'Smartsheet-style predecessor: implicit FS on the predecessor’s END date; with several predecessors the LATEST drives the start. Cycles and ancestor/descendant links are refused before any write, with the loop named. Rows can be given as ids or Jira keys.',
      inputSchema: obj({
        succRowId: num('Successor row id (alternative to succKey)'),
        succKey: str('Successor Jira issue key (alternative to succRowId)'),
        predRowId: num('Predecessor row id (alternative to predKey)'),
        predKey: str('Predecessor Jira issue key (alternative to predRowId)'),
        type: str('Dependency type (default FS)', { enum: ['FS', 'SS', 'FF', 'SF'] }),
        lag: num('Lag in working days'),
      }),
      run: async (a) => call('POST', '/api/dependencies', {
        succRowId: await rowId(a, 'succRowId', 'succKey'),
        predRowId: await rowId(a, 'predRowId', 'predKey'),
        type: a['type'], lag: a['lag'],
      }),
    },
    remove_dependency: {
      description: 'Remove a dependency by its id (each entry in a row’s predecessors[] carries it).',
      inputSchema: obj({ dependencyId: num('Dependency id') }, ['dependencyId']),
      run: (a) => call('DELETE', `/api/dependencies/${a['dependencyId']}`),
    },
    recompute_schedule: {
      description: 'Run the full forward scheduling pass (e.g. after calendar changes).',
      inputSchema: obj({}),
      run: () => call('POST', '/api/schedule/recompute', {}),
    },

    /* ---------- boards / gantt / story ---------- */
    get_board: {
      description: 'Kanban board (committed work in six stage columns) or the Pinned board. sheetIds "-1" means explicitly none.',
      inputSchema: obj({
        sheetIds: str('Comma-separated sheet ids; empty = all; -1 = none'),
        featIds: str('Comma-separated FEAT row ids; -1 = none (feat list comes in the board response)'),
        labels: str('Comma-separated labels'),
        owners: str('Comma-separated owners'),
        commit: str('Commit states to show: comma of committed,deferred,blank — overrides the board default (kanban: committed only)'),
        pinned: bool('true for the Pinned board'),
      }),
      run: (a) => call('GET', '/api/board' + qs({
        sheetIds: a['sheetIds'], featIds: a['featIds'], labels: a['labels'], owners: a['owners'],
        commit: a['commit'], pinned: a['pinned'] ? 1 : undefined,
      })),
    },
    get_commit_board: {
      description: 'Commit triage board: Undecided / Deferred / Committed lanes, grouped by epic.',
      inputSchema: obj({
        sheetIds: str('Comma-separated sheet ids; -1 = none'),
        featIds: str('Comma-separated FEAT row ids; -1 = none'),
        labels: str('Comma-separated labels'),
        commit: str('Commit states to show: comma of committed,deferred,blank'),
      }),
      run: (a) => call('GET', '/api/commit-board' + qs({ sheetIds: a['sheetIds'], featIds: a['featIds'], labels: a['labels'], commit: a['commit'] })),
    },
    get_gantt: {
      description: 'Gantt data. scope=sheet for one epic’s full task tree (give sheetId or key); scope=global for the cross-epic FEAT rollup (task deps lifted to FEATs, "via task").',
      inputSchema: obj({
        scope: str('sheet | global', { enum: ['sheet', 'global'] }),
        ...sheetRef,
        sheetIds: str('Global scope: comma-separated epic filter; -1 = none'),
        featIds: str('Global scope: comma-separated FEAT filter; -1 = none'),
        labels: str('Comma-separated labels'),
        committedOnly: bool('Only committed rows'),
      }, ['scope']),
      run: async (a) => call('GET', '/api/gantt' + qs({
        scope: a['scope'], pull: a['scope'] === 'sheet' ? 'all' : 'feat',
        sheetId: a['scope'] === 'sheet' ? await sheetId(a) : undefined,
        sheetIds: a['sheetIds'], featIds: a['featIds'],
        labels: a['labels'], committedOnly: a['committedOnly'] ? 1 : undefined,
      })),
    },
    get_story: {
      description: 'The hand-written executive story shown above the kanban (max 4 lines).',
      inputSchema: obj({}),
      run: () => call('GET', '/api/story'),
    },
    add_story_line: {
      description: 'Add one executive-story line (refused past 4 — an executive summary that grows stops being one).',
      inputSchema: obj({ text: str('The line (≤300 chars)') }, ['text']),
      run: (a) => call('POST', '/api/story', { text: a['text'] }),
    },
    edit_story_line: {
      description: 'Rewrite one executive-story line; empty text removes it.',
      inputSchema: obj({ storyId: num('Story line id from get_story'), text: str('New text; empty removes the line') }, ['storyId', 'text']),
      run: (a) => call('PATCH', `/api/story/${a['storyId']}`, { text: a['text'] }),
    },

    /* ---------- export / jira / git ---------- */
    export_data: {
      description: 'Full-fidelity export (nothing is lost: comments, labels, dates, date-missed, tested, tri-state commit, custom columns, inheritance marks). view=board|pinned|commit exports exactly what that tab shows. One sheet (sheetId or key) or scope=workbook for everything.',
      inputSchema: obj({
        format: str('Export format (default json)', { enum: ['json', 'csv', 'tsv', 'md', 'html'] }),
        scope: str('sheet | workbook', { enum: ['sheet', 'workbook'] }),
        ...sheetRef,
        view: str('Per-tab export', { enum: ['board', 'pinned', 'commit'] }),
        commit: str('Commit states to include: comma of committed,deferred,blank'),
        save: bool('Also write the file into ~/Downloads on the server host'),
      }),
      run: async (a) => call('GET', '/api/export' + qs({
        format: a['format'] ?? 'json', scope: a['scope'],
        sheetId: (a['sheetId'] != null || a['key']) ? await sheetId(a) : undefined,
        view: a['view'], commit: a['commit'], save: a['save'] ? 1 : undefined,
      })),
    },
    get_jira_payloads: {
      description: 'The whole local diff as ready-to-send Jira Data Center REST v2 JSON operations (method/path/body each; unresolved instance config appears as __TODO_*__ placeholders).',
      inputSchema: obj({ save: bool('Also write the JSON into ~/Downloads on the server host') }),
      run: (a) => call('GET', '/api/push/payloads' + qs({ save: a['save'] ? 1 : undefined })),
    },
    get_jira_mapping: {
      description: 'The Chia→Jira field-mapping contract (config/jira.mapping.ts): where every Chia field lands in Jira (native field, custom field, label, comment, transition, issue link, or skip-with-reason), including required flags. One Chia change can expand to several Jira calls.',
      inputSchema: obj({}),
      run: () => call('GET', '/api/push/mapping'),
    },
    get_required_fields: {
      description: 'Mandatory-at-creation fields per level (epic/feat/task/subtask) — company-specific, from the mapping plus the admin runtime override. A create without them is refused (missing_required).',
      inputSchema: obj({}),
      run: () => call('GET', '/api/required-fields'),
    },
    get_git_status: {
      description: 'GitHub integration state: configured?, token fingerprint and expiry (never the token), watched repos.',
      inputSchema: obj({}),
      run: () => call('GET', '/api/git/status'),
    },
    push_to_jira: {
      description: 'Replay the compiled local diff against the connected Jira Data Center. Refused in demo mode. Unresolved __TODO__ placeholders fail that group with the placeholder named.',
      inputSchema: obj({
        rowId: num('Limit the push to one row'),
        sheetId: num('Limit the push to one sheet'),
      }),
      run: (a) => call('POST', '/api/push', { rowId: a['rowId'], sheetId: a['sheetId'] }),
    },
    pull_from_jira: {
      description: 'Pull mapped fields (summary, description, labels, status→stage, comments with author and created time) from Jira. Dirty local fields are kept.',
      inputSchema: obj({
        rowId: num('Limit the pull to one row'),
        sheetId: num('Limit the pull to one sheet'),
      }),
      run: (a) => call('POST', '/api/pull', { rowId: a['rowId'], sheetId: a['sheetId'] }),
    },
    git_sync: {
      description: 'Poll one watched GitHub repo now: commits and pull requests, match issue keys, attach links. A merged PR satisfies the close gate.',
      inputSchema: obj({ repoId: num('Watched repo id from get_git_status') }, ['repoId']),
      run: (a) => call('POST', '/api/git/sync', { repoId: a['repoId'] }),
    },
    get_git_commits: {
      description: 'Recent commits from watched repos, linked to rows by issue key. merges=true for merge commits only.',
      inputSchema: obj({ merges: bool('Only merge commits') }),
      run: (a) => call('GET', '/api/git/commits' + qs({ merges: a['merges'] ? 1 : undefined })),
    },
  }
}

/* ---------------- shared JSON-RPC dispatcher ---------------- */

export type RpcMessage = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> }

export const PROTOCOL_VERSION = '2024-11-05'

export const SERVER_INFO = { name: 'chia', version: '1.1.0' }

export const INSTRUCTIONS =
  'Chia: a Google-Sheets-style planner over Jira Data Center. Start with list_sheets, then '
  + 'get_rows for a sheet. Rows and sheets can be addressed by Jira key everywhere (key / '
  + 'parentKey / succKey / predKey — e.g. PROJ-460) instead of internal ids. Only committed '
  + 'rows reach the kanban board (set_commit). Marking done is close-gated (add_link first) '
  + 'and offers Testing/Automation spawns.'

/**
 * Handle one JSON-RPC message. Returns the response object, or null for
 * notifications (which must get no response on any transport).
 */
export async function handleRpc(req: RpcMessage, tools: Record<string, Tool>): Promise<Record<string, unknown> | null> {
  const { id, method, params } = req
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result })
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof params?.['protocolVersion'] === 'string' ? params['protocolVersion'] : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      })
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({
        tools: Object.entries(tools).map(([name, t]) => ({
          name, description: t.description, inputSchema: t.inputSchema,
        })),
      })
    case 'tools/call': {
      const name = String(params?.['name'] ?? '')
      const tool = tools[name]
      if (!tool) return fail(-32602, `Unknown tool: ${name}`)
      try {
        const result = await tool.run((params?.['arguments'] as Record<string, unknown>) ?? {})
        return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] })
      } catch (e) {
        return reply({ content: [{ type: 'text', text: String((e as Error).message ?? e) }], isError: true })
      }
    }
    default:
      if (id === undefined || id === null) return null   // unknown notification: ignore
      return fail(-32601, `Method not found: ${method}`)
  }
}

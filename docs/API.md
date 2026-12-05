# Chia — API Reference

Every capability of the UI is available over plain JSON HTTP. The server is
self-describing: `GET /api` returns this same endpoint map at runtime.

- Base URL: `http://<host>:<port>` (default port set at install time)
- All requests and responses are JSON unless noted (exports can be CSV/TSV/MD/HTML).
- Send `content-type: application/json` **only** when a body is present —
  Fastify rejects an empty body that claims to be JSON.
- Errors are always `{ "error": { "code": "<slug>", "message": "<human text>" } }`
  with an appropriate 4xx status.
- No endpoint ever returns the Jira PAT, the GitHub token, or any password.
  Status endpoints expose fingerprints and expiry dates only.

Authentication: everything except the admin area is open on the trusted
network. Admin routes require a session cookie from `POST /api/admin/login`.

---

## Meta

### `GET /healthz`
Liveness. `{ ok: true }` when the process is up.

### `GET /readyz`
Readiness — DB open and migrated.

### `GET /api`
Self-describing endpoint index, grouped exactly like this document.

### `POST /mcp`
Model Context Protocol endpoint (streamable-HTTP, stateless): POST JSON-RPC
2.0 messages, get `application/json` back (notifications → 202). 37 typed
tools covering this whole API, all addressable by **Jira key** (`key`,
`parentKey`, `succKey`/`predKey`) as well as by id — see
**[docs/MCP.md](MCP.md)**. A stdio twin runs with `npm run mcp`.

### `GET /api/resolve?key=…`
Resolve a Jira issue key (`PROJ-460`), sheet short code (`UA`) or sheet/epic
name — case-insensitive — to local ids:
`{ kind: "row"|"sheet", rowId, sheetId, level, summary, issueKey }`.
404 with a readable message when nothing matches.

### `GET /api/app/bootstrap`
Everything the SPA needs to boot in one call:

```json
{
  "demo": true,
  "workbook": { "id": 1, "name": "…" },
  "sheets": [ { "id": 41, "name": "Unified Auth", "shortCode": "UA", "epicKey": null } ],
  "stages": ["to_start","in_progress","done","testing_pending","testing_done","automation_done"],
  "allowedChildren": { "epic": ["feat"], "feat": ["task","subtask"], "task": ["subtask"], "subtask": [] },
  "people": [], "kpis": [], "labels": [], "fields": []
}
```

`allowedChildren` is the nesting law: EPIC→FEAT only, FEAT→TASK/SUBTASK,
TASK→SUBTASK, SUBTASK is a leaf.

---

## Setup (install wizard)

| Route | What it does |
|---|---|
| `GET /api/setup/state` | Which steps are complete |
| `POST /api/setup/verify` | Test a Jira URL + PAT without storing |
| `POST /api/setup/jira` | Store Jira URL/project/email/PAT + default component/sub-component |
| `POST /api/setup/admin` | Set the admin passphrase |
| `POST /api/setup/discover` | Pull epics from Jira to pick sheets |
| `POST /api/setup/skip` | Demo mode: seed the sample workbook |
| `POST /api/setup/git-token` | One-shot GitHub token install — **409 once a token exists** (rotation is then admin-only) |

The Jira PAT and GitHub token are write-only: stored envelope-encrypted
(per-record AES-256-GCM key wrapped by the KEK in `data/.kek`) and never
readable again through any route.

## Demo

| Route | What it does |
|---|---|
| `POST /api/demo/reset` | Wipe demo data |
| `GET /api/demo/state` | Demo flag + row/sheet/dep counts |

---

## Sheets (one sheet = one EPIC)

### `POST /api/sheets`
Body `{ "name": "Billing Rework", "epicKey": "PROJ-900"? }` →
`{ ok, sheetId }`. The sheet is born with its EPIC row (serial 1), stamped
with the configured Component/Sub-component, which every row beneath inherits
until it sets its own.

### `PATCH /api/sheets/:id` — body `{ "name": "…" }` rename.
### `DELETE /api/sheets/:id` — archive the sheet.
### `GET /api/sheets/:id/rows`
The fully hydrated grid. Each row carries:
`id, level (epic|feat|task|subtask), parentId, serial, issueKey, summary,
description, stage, blocked, committed (1|0|null — tri-state), pinned,
start, end, duration, scheduleMode, predecessors[], labels[], values{},
inheritedFrom{}, overdue, overdueDays, dueSoon, dueInDays, comments,
lastComment, lastCommentAt, commentedSinceClear, critical, slack, feat,
barColor, spawned, spawnTemplate, syncState, dirty`.

Each predecessor: `{ id, type: FS|SS|FF|SF, lag, serial, token, issueKey,
summary, predStart, predEnd, implied, crossSheet, driving }` — `driving: true`
marks the predecessor that actually sets the date when there are several
(the **latest** end wins).

### Standup comment status
- `POST /api/sheets/:id/comments/clear-status` — mark everything "seen".
  Non-destructive: comments are never deleted, the row tick just resets.
- `POST /api/comments/clear-status` — same, across every sheet.
- `DELETE /api/sheets/:id/comments` — actually delete a sheet's comments
  (destructive; the UI confirms this one).

---

## Rows

### `POST /api/rows`
Body `{ sheetId, level, parentRowId, summary, description?, duration?, durationUnit: d|ed|h?, afterRowId?, fields? }`.
`fields` is a `{ key: value }` map of creation-time column values
(`{"priority":"High","owner":{"name":"asharma"}}`) — **fields marked required
for this level must be present or the save is refused with 400
`missing_required` (listing exactly what is missing)**. Inheritable fields
count as filled when the epic provides them; unknown keys → 400 `no_field`.
Rules enforced here, not just in the UI:
- `level` must be `epic|feat|task|subtask` → else **400**
- non-epic without `parentRowId` → **400 missing_parent**
- illegal nesting (FEAT under FEAT, TASK under EPIC, anything under SUBTASK)
  → **409 bad_nesting** with a sentence naming the rule.
- A new FEAT takes the next free Gantt palette slot; children inherit its color.
- FEATs/EPICs never take a duration (they roll up); tasks default to 5d anchored
  to the parent start so they never fall in the undated tray.

### `DELETE /api/rows/:id` — soft delete (restorable in DB).
### `POST /api/rows/:id/text` — `{ summary?, description? }`.
### `PATCH /api/cells` — `{ rowId, fieldKey, value | null }` (null clears, so
inheritance from the sheet/epic level resumes).

### `POST /api/rows/:id/stage`
Body `{ stage, override? }`. Moving to `done`:
1. Checks the **close gate** — at least one code link (Gerrit/commit/PR) or a
   design doc. Fails with **409 close_gate** listing each rule's pass/fail.
2. On success returns a **spawn offer**:
   `{ ok, stage, spawn: { templates: [{ id: "testing", summary, owner }, { id: "automation", … }] } }`
   — one prompt per template, as separate creations.

### `GET /api/rows/:id/close-gate` → `{ pass, rules: [{ id, label, ok }] }`

### `POST /api/rows/:id/spawn`
Body `{ templates: [{ id: "testing"|"automation", summary, description?, owner?, stage?, committed? }] }`.
Creates the follow-up tickets, each labeled (`testing`/`automation` +
`spawned`), committed by default, FS-linked to the source so the Gantt shows
the hand-off. The **spawn ledger** (`UNIQUE(source_issue, template)`) makes
this idempotent: a second call returns `created: []`,
`skipped: [{ template, reason: "already created as PROJ-…" }]`.

### `POST /api/rows/:id/spawn-skip` — `{ templates: ["testing"] }` records
"deliberately not created" so the offer stops reappearing.

### `POST /api/rows/:id/commit`
Tri-state: `{ committed: true | false | null }` → committed / deferred / blank.
Response echoes `{ committed: 1 | 0 | null }`. Only committed rows appear on
the kanban board; every state appears on the commit board in its lane. Each
change is written to `commit_log`.

### `POST /api/rows/:id/pin` — `{ pinned: bool }`. Pinned cards float in their
column and populate the separate Pinned board.
### `POST /api/rows/:id/blocked` — `{ blocked: bool }` red state.

### Labels — `PATCH /api/rows/:id/labels`
`{ add: [], remove: [] }` → `{ ok, labels, rejected }`. Labels must exist in
the admin catalog (and contain no whitespace — Jira would refuse them);
offenders come back in `rejected`, **not** as an error, so one bad label never
blocks the rest.

### Links — `POST /api/rows/:id/links`
`{ type: gerrit|commit|pr|design|other, url, title? }`. Duplicate URL → 409.
`DELETE` with `{ url }` removes. Links are the close-gate evidence.

### Comments
- `GET /api/rows/:id/comments` — newest first, with `author_display`.
- `POST /api/rows/:id/comments` — `{ body }`. Authorship is **always** the
  Jira service-token account; there is no "post as" choice because Jira DC
  will attribute the REST call to the PAT user no matter what the app claims.
- `DELETE /api/comments/:id` — remove one; `DELETE /api/rows/:id/comments` — all for a row.

---

## Scheduling

Dates are computed server-side so every client agrees. Working-day arithmetic
is **inclusive**: start Monday + 5d ends Friday; a 1-day task starts and ends
the same day. Weekends are non-working by default; admin holidays are
calendar exceptions (a weekend can also be marked working).

### `PATCH /api/rows/:id/schedule`
Body any of `{ start, end, duration, durationUnit: d|ed|h, mode: auto|manual, preview? }`.
- Editing `end` with a `start` derives `duration` (inclusive working days)
  and returns the row to day units.
- `durationUnit: "h"` stores the estimate in hours; the calendar span uses
  the admin working-day length (12h at 8h/day → 2 days). Unknown units → **400**.
- `end` before `start` → **400**.
- `preview: true` computes the blast radius without writing.

### `POST /api/dependencies`
`{ succRowId, predRowId, type?: FS|SS|FF|SF (default FS), lag?: 0 }`.
Smartsheet semantics: you reference the predecessor's **serial number** in the
UI; the implicit relationship is FS — successor starts the next working day
after the predecessor's end. With multiple predecessors, the **latest** one
wins and is flagged `driving` in the row payload.

Refusals (always before any write):
- **409 scope** — a predecessor must be a sibling-scope row: same-FEAT /
  same-EPIC / cross-EPIC rows per the picker's groups; never an ancestor or
  descendant of the successor.
- **409 cycle** — names the loop: `"…: PROJ-12 → #4 → PROJ-12. No dates were changed."`

### `DELETE /api/dependencies/:id` — the id each `predecessors[]` entry carries.
### `GET /api/rows/:id/predecessor-candidates`
Grouped picker feed: same FEAT, same EPIC, other epics (whole), each other
epic's contents. Ancestors/descendants are pre-excluded.
### `POST /api/schedule/recompute` — full forward pass (e.g. after calendar edits).

---

## Boards & Gantt

### `GET /api/board`
Kanban: six stage columns `{ id, label, rows: [card…] }`, plus a `summary`
block computed over the filtered set — `{ total, byStage, blocked, overdue,
dueSoon, updated, donePct }` — which powers the dashboard strip. Only **committed**
rows (that is the board's reason to exist — there is no "show everything"
escape hatch). Query params:
- `sheetIds=41,44` — any checked subset of epics; empty = all; **`-1` = explicitly none** (the "Uncheck all" sentinel — returns empty columns rather than falling back to "all")
- `featIds=12,15` — same semantics for FEATs (`-1` = none); the response's `feats` array feeds the dropdown
- `commit=committed,deferred,blank` — any mix of the tri-state; an explicit
  choice **overrides the committed-only default** (and the pinned board's
  any-state default). Unknown values are ignored. The response's
  `committedOnly` flips to `false` when the override is active
- `labels=JAN-2027,...`, `owners=ana,...` — OR within a filter, AND across filters
- `pinned=1` — the Pinned board: hand-picked cards regardless of commit state.

### `GET /api/commit-board`
Tri-state triage: columns `undecided | deferred | committed`, each grouped by
epic: `{ id, label, count, groups: [{ sheetId, name, epicKey, rows }] }`.
Same `sheetIds` / `featIds` / `commit` / `labels` / `owners` / `kpis` params,
same `-1` sentinel; also returns `feats` for the dropdown.

### `GET /api/gantt`
Params: `scope=sheet&sheetId=41&pull=all` (single-epic full tree) or
`scope=global&pull=feat` (FEAT rollup across epics). Filters:
`sheetIds`, `featIds`, `labels`, `owners`, `committedOnly=1` — `-1` in
`sheetIds`/`featIds` = explicitly none. Returns
`{ bars, deps, feats, sheets, holidays, criticalCount, overdueCount, undated }`.
In the global rollup, task-level dependencies are lifted to their FEAT
ancestors and labeled "via task" so cross-epic hand-offs stay visible.

### Executive story (top-of-kanban, hand-written)
- `GET /api/story` → `{ max: 4, items }`
- `POST /api/story` `{ text }` — **409 full** at 4 lines ("an executive
  summary that grows stops being one")
- `PATCH /api/story/:id` `{ text }` — empty text deletes the line
- `DELETE /api/story/:id`

---

## Import / Export / Jira push

### `GET /api/export`
Full-fidelity export — nothing a column holds is allowed to vanish.
Params:
- `format=csv|tsv|json|md|html` (default csv)
- `scope=sheet&sheetId=41` or `scope=workbook`
- `view=board|pinned|commit` — **per-tab export**: reproduces exactly what
  that tab shows (same filters — `sheetIds`, `featIds`, `commit`, `labels`,
  `owners` — plus a `Board column` field)
- `save=1` — the server also writes the file into `~/Downloads` and returns
  the absolute path (for environments where browser downloads are hijacked)

Columns include: Epic, #, Level, Key, Summary, Description, Stage, Blocked,
**Date missed**, Commit (words: committed/deferred/blank — the tri-state
survives), Pinned, Priority, Component, Sub-component, KPI, owners, Reviewer,
Predecessors (serial tokens + type + lag), Duration, Start, End, Testing,
**Tested**, Automation, Links, Labels, Critical, Slack, Due soon, comment
status/count and **full comment text** — plus every admin-added column, with
inherited values marked.

### `GET /api/push/payloads`
The whole local diff compiled into **grouped, ordered Jira DC REST v2 calls**
by the mapping-driven push compiler. One Chia change can be several Jira
calls — a new task carrying a link is ① `POST /issue` ② `POST
/issue/{key}/comment` — so the response makes the expansion explicit:

```json
{
  "groups":     [{ "group": "row:7", "rowId": 7, "key": null, "summary": "…", "calls": 2 }],
  "operations": [{ "group": "row:7", "seq": 1, "op": "create", "chiaFields": ["summary","owner"],
                   "method": "POST", "path": "/rest/api/2/issue", "body": { "fields": {…} } },
                 { "group": "row:7", "seq": 2, "op": "comment", "chiaFields": ["links(pr)"],
                   "method": "POST", "path": "/rest/api/2/issue/{createdKey}/comment",
                   "body": { "body": "pr: https://… — title" } }],
  "skipped":    [{ "rowId": 7, "chia": "predecessors", "reason": "Jira links cannot express SS/FF/SF…" }]
}
```

Replay group by group, `seq` order inside a group; `{createdKey}` means "the
key returned by this group's create call". `__TODO_*__` ids come from
`config/jira.instance.ts`; WHERE each Chia field lands comes from
`config/jira.mapping.ts`. `?save=1` writes the JSON to `~/Downloads`;
`?rowId=`/`?sheetId=` narrow the diff.

### `GET /api/push/mapping`
The Chia→Jira field-mapping contract: **one mapping per item type** (`byLevel`:
epic/feat/task/subtask each with their own complete rule set), plus the
flattened `rules` and a `legend` of target kinds (field / namefield /
customfield / label / comment / transition / issuelink / skip). Edit
`config/jira.mapping.ts` to retarget a field — the compiler reads only this.

### `GET /api/required-fields`
Mandatory-at-creation fields per level — company-specific: the mapping's
`required` flags unless the admin override replaces a level. The bootstrap
payload carries the same `requiredFields` for the UI.

### `PUT /api/admin/required-fields` (admin)
`{ "override": { "task": ["priority","owner"] } }` — the listed level REPLACES
its mapping defaults; other levels keep theirs; `{ "override": null }` clears.
Levels and field keys are validated.

### `POST /api/push`, `POST /api/push/apply`, `POST /api/pull`, `POST /api/pull/apply`
Demo mode is unchanged: `POST /api/push` returns **409 `demo_mode`** and
`POST /api/push/apply` only simulates locally. When a Jira connection is
configured and verified, both push routes replay `GET /api/push/payloads`
group by group (`src/server/jira/apply.ts`). `{createdKey}` is filled from
the create response. A newer Jira `updated` timestamp than `remote_updated_at`
skips that group. An unresolved `__TODO_*__` fails the op and names the
placeholder. Failures stop that group only and do not clear its dirty flags.
429/5xx retry with exponential backoff.

`POST /api/pull` and `POST /api/pull/apply` refresh summary, description,
labels (union), status→stage, and comments (`author` + `jira_created_at`).
Dirty local fields are kept and listed in `skipped`.

`POST /api/git/simulate` (demo-only) fabricates a merged commit so the
close-gate/git flow is walkable without GitHub. `POST /api/git/sync`
`{ repoId }` polls commits and pull requests the same way the scheduler does.

---

## Git

| Route | What it does |
|---|---|
| `GET /api/git/status` | Configured? Fingerprint + expiry **only**, never the token |
| `PUT /api/git/token` | Rotate (admin session required). Verified against `GET /user` with the expected login **before** sealing |
| `POST /api/setup/git-token` | Install-time one-shot; 409 forever after |
| `POST /api/git/repos` (admin) | Watch a repo |
| `POST /api/git/repos/:id/parse` | Scan commits/PRs for issue keys; a 401 marks the token dead (UI then — and only then — shows a token field) |
| `GET /api/git/commits` | Recent commits; `merges=1` for merges only |

## Admin (session-gated)

Credentials exist **only** here; the rest of the app has no login. Every
route below requires the session cookie from login (else 401).

### Session
| Route | What it does |
|---|---|
| `POST /api/admin/login` | `{ username, password }` → session cookie |
| `POST /api/admin/logout` | Kill the session (the cookie stops working immediately) |
| `GET /api/admin/session` | `{ admin: bool }` — is this cookie live? |
| `PUT /api/admin/passphrase` | Change the admin password (scrypt-hashed) |

### KPIs
| Route | What it does |
|---|---|
| `GET /api/admin/kpis` | Catalog, archived last |
| `POST /api/admin/kpis` | `{ label, description?, color?, key? }` — key derived from the label; duplicate key → 409 |
| `GET /api/admin/kpis/:id/usage` | How many rows reference it (drives the safe-delete dialog) |
| `DELETE /api/admin/kpis/:id` | Safe-delete modes: strip from rows / keep values |

### Labels
| Route | What it does |
|---|---|
| `GET /api/admin/labels` | Catalog |
| `POST /api/admin/labels` | Whitespace refused with a hyphenated suggestion; case-insensitive near-duplicates → 409 |
| `POST /api/admin/labels/bulk` | `{ names: ["JAN-2027", …] }` — adds many, reports `added` and `skipped` |
| `DELETE /api/admin/labels/:id` | Remove from the catalog |

### People
| Route | What it does |
|---|---|
| `GET /api/admin/people` | Everyone the owner/reviewer pickers offer |
| `POST /api/admin/people` | `{ displayName, username?, jiraName?, role? }` — username derived from the display name, separators collapsed |
| `PATCH /api/admin/people/:id` | Update |
| `DELETE /api/admin/people/:id` | Remove |

### Custom fields
| Route | What it does |
|---|---|
| `GET /api/admin/fields` | Every column definition |
| `POST /api/admin/fields` | `{ label, kind, levels?, options?, jiraFieldId? }` — kinds: text/longtext/number/date/select/multiselect/user/url/checkbox/duration; new columns ride along in exports automatically |
| `PATCH /api/admin/fields/:id` | Update (label, options, levels, hidden…) |
| `DELETE /api/admin/fields/:id` | Remove the column |

### Calendars
| Route | What it does |
|---|---|
| `GET /api/admin/calendars` | Calendars with their exceptions |
| `POST /api/admin/calendars/:id/holidays` | `{ date, endDate?, label?, working? }` — a range adds each day; `working: true` makes a weekend count. Weekends are off by default; changes reshape every computed date on the next recompute |
| `DELETE /api/admin/calendars/:id/holidays/:date` | Remove one exception |

### Required fields / Jira connection / health
| Route | What it does |
|---|---|
| `GET/PUT /api/admin/required-fields` | Runtime override of mandatory-at-creation fields (see above) |
| `GET/PUT /api/admin/month-labels` | Auto month labels: `{ enabled, prefix, basis: "start"\|"end" }`. On, every task/subtask carries a label for its START month by default (start `2026-12-01` → `dec-2026`, or `pan-dec-2026` with prefix `pan`; basis `end` buckets by due month instead); the label follows the date on reschedule; prefix or basis switch re-stamps; hand-added labels untouched. **A prefix is required — with no prefix nothing is stamped** (and clearing it strips old stamps). Prefix: lowercase/digits/hyphens, ≤20 chars |
| `GET/PUT /api/admin/work-hours` | `{ hoursPerDay: 1–24 }` (default 8) — the working-day length that hour durations convert against; saving recomputes the schedule |
| `GET /api/admin/jira-connection` | Connection state, token redacted to a fingerprint |
| `PUT /api/admin/jira-connection` | Update URL/project/PAT (write-only) |
| `POST /api/admin/jira-connection/test` | Verify without storing |
| `GET /api/admin/health` | KEK fingerprint, DB size, migration level |
| `GET /api/admin/audit` | The audit trail |

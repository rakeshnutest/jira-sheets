# Chia (JiraSheets) — Spec

A Google-Sheets-style web app over **Jira Data Center**. Hierarchy is `Workbook → Sheet (EPIC) → FEAT → TASK → SUBTASK`, with a six-stage Kanban board of committed work, comment sync, auto-spawned QA follow-ups, and full export. Shipped under the product name **Chia** — §17 records the as-built state.

- **Status:** v1 built and verified. §1–§16 original design · §17 as-built record · **§18 rebuild blueprint** — §18 plus docs/API.md, docs/UI.md and docs/MCP.md are sufficient to reimplement the system from scratch; the six test suites are the acceptance criteria
- **Target Jira:** Jira Data Center / Server (self-hosted), REST API **v2** + Agile API 1.0
- **Store of record:** persistent on-disk **SQLite** (WAL), survives restarts; Jira remains authoritative for a defined subset of fields

---

## 1. Assumptions

These were not confirmed; they are the defaults the spec builds on. Each is cheap to change.

| # | Assumption | Change cost |
|---|---|---|
| A1 | Jira DC 8.14+ so **Personal Access Tokens** are available (`Authorization: Bearer <PAT>`) | Low — fall back to Basic auth with username+password |
| A2 | **Multi-user app, single service PAT.** Many people use the app; **one admin-supplied Jira PAT** performs all Jira calls, set at install and updatable in the admin dashboard (§6.1, §8.8). App identity is separate from Jira identity | — |
| A2c | **No app login in v1.** Users *identify* themselves (pick their name once) rather than authenticate; access is restricted at the network layer, and only the admin dashboard is password-protected because it holds the PAT (§6.1). Accounts, roles and SSO are deferred to M12 with the schema seams already in place | Low — additive |
| A2b | SQLite stays the store of record. One backend process serializes writes (WAL gives concurrent readers), which holds comfortably to a few dozen concurrent editors; past that it's a Postgres swap behind the same schema (§12.2) | Low |
| A3 | Stack: React + TypeScript + TanStack Table (grid) / TanStack Query (sync), Node + Fastify backend, `better-sqlite3` + Drizzle | Low — the data model and API in §4/§9 are framework-agnostic |
| A4 | `FEAT` is a real Jira issue type (named `Feature`, or `Story`). Configurable per workbook, see §3.2 | Low |
| A5 | `TASK` is a **standard issue type sibling** of FEAT (not a sub-task), so Epic Link + Sprint are settable on it — matches your "for task epic and sprint should be posted" | Low — sub-task mode specced in §3.2 |
| A6 | Projects are **company-managed** (classic). Epic parentage therefore uses the **Epic Link** custom field, *not* `fields.parent` | — this is a hard Jira DC fact, see §6.4 |
| A7 | Owner / Co-owner / Design doc may or may not exist as Jira custom fields. Both cases supported: mapped or local-only (§5.3) | — |

---

## 2. Goals / Non-goals

### Goals
- Spreadsheet ergonomics: keyboard nav, range select, copy/paste, fill-down, undo/redo, column resize/reorder/hide, freeze panes.
- One workbook **per Jira project**, many workbooks side by side.
- One sheet **per EPIC**. Rows are FEATs with collapsible TASK children.
- Fully user-definable columns, including arbitrary Jira custom fields discovered at runtime.
- Create in Jira from the sheet, **or** attach an existing issue key.
- Editable **summary and description on every item**, at every level (§5.5).
- Four levels deep: EPIC → FEAT → TASK → **SUBTASK**, each creatable in Jira with the right parentage.
- A **tri-state Commit** field — blank / deferred / committed — that decides what reaches the Kanban, and a three-column **Commit board** (§8.3) to triage it in bulk, filtered by label.
- An **admin dashboard** (§8.8) owning the Jira PAT, the KPI catalog, the label catalog, and the stage colours.
- **Colour coding** throughout: not started white, in progress yellow, done green, blocked red (§7.7).
- A six-stage pipeline: To start → In progress → Done → Testing pending → Testing done → Automation done (§7.1).
- **Done auto-spawns a Testing ticket and an Automation ticket**, idempotently (§7.6).
- Status stages, labels, and comments round-trip to Jira.
- Kanban board of committed items, filtered by label and owner, refreshable from Jira on demand.
- **Smartsheet-style scheduling** (§5.7, §7.8): a serial row number, a Predecessors column taking those numbers with FS/SS/FF/SF and lag, a Duration in days, and **End date computed** from them against a working calendar. Dependencies cross FEATs, sheets, and workbooks.
- A **Gantt chart per epic** (§8.5) — **one colour per FEAT** — plus **saved custom Gantt views** including a global one that pulls FEAT activities across every epic, with cross-epic dependency arrows, critical path, slack, and baselines.
- An admin **working calendar**: weekends non-working by default, plus a holiday list (§8.8).
- Download everything: sheet, workbook, board.
- **Every instance-specific id lives in one placeholder config file** (§14), so wiring it to your real Jira is a single-file edit.
- **One-script install** with the port as a parameter: `./install.sh --port 8080` (§15).

### Non-goals (v1)
- Spreadsheet formulas / cell expressions.
- Real-time multi-cursor collaboration.
- Jira workflow/permission administration.
- Writing Jira attachments.
- Jira Cloud support (the API dialect differs; §12 notes the seam).

---

## 3. Information architecture

### 3.1 Object model

```
Connection            one Jira DC base URL + PAT
  └── Workbook        bound to exactly one Jira project (+ optional board, default sprint)
        ├── FieldDef[]    column definitions, scoped global / per-level / per-sheet
        ├── Sheet         ⇔ one Jira EPIC   (tab at the bottom, Sheets-style)
        │     └── Row     level = FEAT, parent_row_id = null
        │           └── Row   level = TASK, parent_row_id = <FEAT row>
        │                 ├── Row          level = SUBTASK, parent_row_id = <TASK row>
        │                 ├── Cell[]       value per FieldDef
        │                 ├── Label[]
        │                 ├── Comment[]
        │                 └── SpawnRecord[]  auto-created Testing / Automation tickets (§7.6)
        └── BoardView[]   saved label/owner/sprint filter sets
```

A `Row` may be **unlinked** (local only, no issue key yet) or **linked** (`issue_key` set). This is the core state distinction that drives the whole UI: unlinked rows show a *Create in Jira* affordance, linked rows show a sync chip.

### 3.2 Hierarchy mapping (per workbook)

Because issue-type names vary per instance, each workbook stores a `hierarchy_map`:

```jsonc
{
  "epic":  { "issuetype_id": "10000", "name": "Epic" },
  "feat":  { "issuetype_id": "10100", "name": "Feature" },
  "task":  { "issuetype_id": "10002", "name": "Task", "mode": "sibling" },
  // mode: "sibling" → post Epic Link + Sprint on the task
  //       "subtask" → post fields.parent = FEAT key; Epic/Sprint inherited, not posted
  "subtask": { "issuetype_id": "10003", "name": "Sub-task", "enabled": true },
  // a real Jira sub-task type (createmeta `subtask: true`); always posts fields.parent
  "epic_link_field": "customfield_10008",   // discovered, see §6.3
  "epic_name_field": "customfield_10009",
  "sprint_field":    "customfield_10004",
  "flagged_field":   "__TODO_CF_FLAGGED__"  // the Blocked flag (§7.1)
}
```

Discovered once at workbook setup via `GET /rest/api/2/field` + `createmeta`, cached in SQLite, refreshable from a **Re-detect Jira schema** button.

---

## 4. Persistence (SQLite, on disk, store of record)

File at `~/.jirasheets/data.db`, mode `0600`. `PRAGMA journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`. Numbered migrations in `migrations/NNN_*.sql`; `schema_version` table; backend refuses to boot on an unknown-future version.

### 4.1 Schema

```sql
-- the Jira instance (one per deployment) ------------------------------------
CREATE TABLE jira_server (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  base_url      TEXT NOT NULL,          -- https://jira.corp.example.com
  jira_version  TEXT,
  verified_at   INTEGER
);

-- app users: identity is app-local, MAPPED to a Jira username (§6.1) --------
CREATE TABLE app_user (
  id             INTEGER PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE,  -- app login
  email          TEXT UNIQUE,
  -- v1 leaves these NULL; they exist so M12 (real accounts/SSO) is additive
  password_hash  TEXT,                  -- argon2id
  password_set_at INTEGER,
  must_change_pw INTEGER NOT NULL DEFAULT 0,
  sso_subject    TEXT UNIQUE,           -- OIDC/SAML subject
  jira_name      TEXT,                  -- MAPPING only, never credentials: drives the
                                         -- Owner/Co-owner/Reviewer pickers, "my items",
                                         -- and board owner filters (§8.4)
  display_name   TEXT,
  avatar_url     TEXT,
  app_role       TEXT NOT NULL DEFAULT 'member',  -- 'admin' | 'member'
  color_idx      INTEGER,               -- stable presence color (§10.6)
  active         INTEGER NOT NULL DEFAULT 1,
  invited_by     INTEGER REFERENCES app_user(id),
  invite_token_hash TEXT, invite_expires_at INTEGER,
  failed_logins  INTEGER NOT NULL DEFAULT 0,
  locked_until   INTEGER,
  created_at     INTEGER NOT NULL,
  last_seen_at   INTEGER
);
CREATE INDEX app_user_jira ON app_user(jira_name);

-- admin-curated KPI catalog (§5.6, §8.8) ------------------------------------
CREATE TABLE kpi_option (
  id             INTEGER PRIMARY KEY,
  key            TEXT NOT NULL UNIQUE,  -- stable slug; the label can be renamed freely
  label          TEXT NOT NULL,
  description    TEXT,
  color          TEXT NOT NULL,         -- palette token, §7.7
  position       INTEGER NOT NULL,
  workbook_id    INTEGER REFERENCES workbook(id) ON DELETE CASCADE,  -- NULL = global
  jira_option_id TEXT,                  -- when mapped to a Jira select field
  active         INTEGER NOT NULL DEFAULT 1,
  archived_at    INTEGER,               -- soft delete; see §8.8 delete semantics
  created_by     INTEGER REFERENCES app_user(id),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

-- admin-curated label catalog (§7.2, §8.8) ----------------------------------
CREATE TABLE label_catalog (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL UNIQUE,  -- the literal Jira label string, no spaces
  description    TEXT,
  color          TEXT NOT NULL,
  category       TEXT,                  -- optional grouping in the picker
  position       INTEGER NOT NULL,
  workbook_id    INTEGER REFERENCES workbook(id) ON DELETE CASCADE,  -- NULL = global
  is_system      INTEGER NOT NULL DEFAULT 0,  -- 'committed','testing','automation',
                                                -- 'spawned' — undeletable (§8.8)
  usage_count    INTEGER NOT NULL DEFAULT 0,   -- refreshed from Jira (§8.8)
  usage_counted_at INTEGER,
  active         INTEGER NOT NULL DEFAULT 1,
  archived_at    INTEGER,
  created_by     INTEGER REFERENCES app_user(id),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

-- THE service credential: one row, admin-supplied, envelope-encrypted --------
CREATE TABLE service_credential (
  id                INTEGER PRIMARY KEY CHECK (id = 1),   -- exactly one
  auth_kind         TEXT NOT NULL,      -- 'pat' | 'basic'
  token_cipher      BLOB NOT NULL,      -- AES-256-GCM(token, DEK)
  token_nonce       BLOB NOT NULL,
  dek_cipher        BLOB NOT NULL,      -- DEK wrapped by the server KEK (§12.1)
  token_fingerprint TEXT,               -- sha256 prefix: "same token?" without decrypting
  basic_username    TEXT,
  jira_name         TEXT,               -- whose account this is, from /myself
  jira_display_name TEXT,
  expires_at        INTEGER,            -- PAT expiry → admin nag (§8.8)
  rotated_at        INTEGER,
  rotated_by        INTEGER REFERENCES app_user(id),
  verified_at       INTEGER,
  last_error        TEXT                -- e.g. '401 — token revoked'
);

-- credential rotation history (events only, never tokens) --------------------
CREATE TABLE credential_rotation (
  id              INTEGER PRIMARY KEY,
  actor_user_id   INTEGER REFERENCES app_user(id),
  old_fingerprint TEXT, new_fingerprint TEXT,
  jira_name       TEXT,
  note            TEXT,
  at              INTEGER NOT NULL
);

-- v1: identity cookie (no password). M12: authenticated sessions. Same shape.
CREATE TABLE session (
  id            TEXT PRIMARY KEY,       -- 256-bit opaque, hashed at rest
  user_id       INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL DEFAULT 'identity',  -- 'identity' | 'authenticated' | 'admin'
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  user_agent    TEXT,
  ip            TEXT,
  revoked_at    INTEGER
);
CREATE INDEX session_user ON session(user_id, expires_at);

-- who can do what, per workbook ---------------------------------------------
CREATE TABLE workbook_member (
  workbook_id INTEGER NOT NULL REFERENCES workbook(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,            -- 'owner' | 'editor' | 'commenter' | 'viewer'
  added_by    INTEGER REFERENCES app_user(id),
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (workbook_id, user_id)
) WITHOUT ROWID;

-- live presence (§10.6); rows expire on heartbeat timeout --------------------
CREATE TABLE presence (
  user_id      INTEGER PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  workbook_id  INTEGER REFERENCES workbook(id) ON DELETE CASCADE,
  sheet_id     INTEGER REFERENCES sheet(id) ON DELETE CASCADE,
  view         TEXT,                    -- 'sheet' | 'board'
  row_id       INTEGER,                 -- cell cursor
  field_id     INTEGER,
  editing      INTEGER NOT NULL DEFAULT 0,
  heartbeat_at INTEGER NOT NULL
) WITHOUT ROWID;

-- audit: who did what, app-side ---------------------------------------------
CREATE TABLE audit_log (
  id            INTEGER PRIMARY KEY,
  actor_user_id INTEGER REFERENCES app_user(id),
  action        TEXT NOT NULL,          -- 'cell.update' | 'row.push' | 'stage.change' | …
  object_type   TEXT, object_id TEXT,
  before        TEXT, after TEXT,       -- JSON, truncated
  at            INTEGER NOT NULL
);
CREATE INDEX audit_actor ON audit_log(actor_user_id, at DESC);
CREATE INDEX audit_object ON audit_log(object_type, object_id, at DESC);

-- workbooks -----------------------------------------------------------------
CREATE TABLE workbook (
  id                INTEGER PRIMARY KEY,
  name              TEXT NOT NULL,
  jira_project_key  TEXT NOT NULL,
  jira_project_id   TEXT,
  jira_board_id     INTEGER,            -- for sprints + board columns
  default_sprint_id INTEGER,
  hierarchy_map     TEXT NOT NULL,      -- JSON, §3.2
  sync_identity_user_id INTEGER REFERENCES app_user(id),  -- whose PAT runs background pulls (§12.1)
  pipeline          TEXT NOT NULL,      -- JSON, §7.1 (six-stage stage map)
  done_gate         TEXT NOT NULL DEFAULT '{}',  -- JSON, §7.4 (close-before-links rules)
  commit_config     TEXT NOT NULL DEFAULT '{}',  -- JSON, §7.5
  spawn_rules       TEXT NOT NULL DEFAULT '{}',  -- JSON, §7.6 (Done → Testing + Automation)
  position          INTEGER NOT NULL,
  archived_at       INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

-- column definitions --------------------------------------------------------
CREATE TABLE field_def (
  id             INTEGER PRIMARY KEY,
  workbook_id    INTEGER NOT NULL REFERENCES workbook(id) ON DELETE CASCADE,
  key            TEXT NOT NULL,         -- stable slug: 'owner', 'design_doc'
  label          TEXT NOT NULL,         -- header text
  kind           TEXT NOT NULL,         -- §5.1
  config         TEXT NOT NULL DEFAULT '{}',  -- JSON: options, number format, url pattern…
  jira_field_id  TEXT,                  -- 'customfield_10021' | 'assignee' | NULL = local-only
  jira_schema    TEXT,                  -- cached JSON schema from /field
  scope          TEXT NOT NULL,         -- 'global' | 'level' | 'sheet'
  levels         TEXT NOT NULL DEFAULT '["feat","task"]',  -- JSON array, which rows show it
  sheet_id       INTEGER REFERENCES sheet(id) ON DELETE CASCADE,  -- scope='sheet'
  required_on_create TEXT DEFAULT '[]', -- JSON array of levels where it blocks creation
  position       INTEGER NOT NULL,
  width          INTEGER DEFAULT 160,
  hidden         INTEGER NOT NULL DEFAULT 0,
  frozen         INTEGER NOT NULL DEFAULT 0,
  UNIQUE (workbook_id, key)
);

-- sheets (= epics) ----------------------------------------------------------
CREATE TABLE sheet (
  id              INTEGER PRIMARY KEY,
  workbook_id     INTEGER NOT NULL REFERENCES workbook(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,        -- tab label; defaults to epic summary
  epic_issue_key  TEXT,                 -- NULL until created/linked
  epic_issue_id   TEXT,
  color           TEXT,
  position        INTEGER NOT NULL,
  calendar_id     INTEGER REFERENCES calendar(id),  -- NULL = workbook/global default (§7.8)
  view_state      TEXT NOT NULL DEFAULT '{}',  -- JSON: collapsed rows, sort, filters, scroll
  archived_at     INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX sheet_epic_uq ON sheet(workbook_id, epic_issue_key)
  WHERE epic_issue_key IS NOT NULL;

-- rows ----------------------------------------------------------------------
CREATE TABLE row (
  id                INTEGER PRIMARY KEY,
  sheet_id          INTEGER NOT NULL REFERENCES sheet(id) ON DELETE CASCADE,
  level             TEXT NOT NULL,      -- 'feat' | 'task' | 'subtask'
  parent_row_id     INTEGER REFERENCES row(id) ON DELETE CASCADE,
  position          REAL NOT NULL,      -- fractional index: cheap reorder, no renumbering
  serial            INTEGER,            -- §5.7 display row number, dense rank over position
                                        -- within the sheet. RECOMPUTED on insert/move/delete;
                                        -- never referenced by dependencies (those use row id)
  summary           TEXT NOT NULL DEFAULT '',
  description       TEXT,               -- Jira wiki markup, §5.5
  issue_key         TEXT,               -- NULL = unlinked
  issue_id          TEXT,
  issue_type_id     TEXT,
  status_id         TEXT,
  status_name       TEXT,
  status_category   TEXT,               -- 'new' | 'indeterminate' | 'done'
  stage             TEXT,               -- derived pipeline stage, §7.1
  blocked           INTEGER NOT NULL DEFAULT 0,  -- orthogonal flag, not a stage (§7.1)
  jira_rank         TEXT,               -- lexorank, for board ordering
  sprint_id         INTEGER,
  -- scheduling (§5.7, §7.8) --------------------------------------------------
  schedule_mode     TEXT NOT NULL DEFAULT 'auto',  -- 'auto' = dates computed from
                                        -- predecessors + duration; 'manual' = pinned by hand
  duration          REAL,               -- number of days; NULL = derived from parent/children
  duration_unit     TEXT NOT NULL DEFAULT 'd',     -- 'd' working days | 'ed' elapsed days
  constraint_kind   TEXT NOT NULL DEFAULT 'asap',  -- 'asap' | 'snet' (start no earlier than)
                                                    -- | 'fnlt' (finish no later than) | 'fixed'
  constraint_date   TEXT,               -- ISO date, for snet/fnlt/fixed
  computed_start    TEXT,               -- engine output; mirrored into the Start date cell
  computed_end      TEXT,               -- engine output; mirrored into the End date cell
  is_milestone      INTEGER NOT NULL DEFAULT 0,    -- duration 0
  total_slack       REAL,               -- days; 0 = on the critical path
  on_critical_path  INTEGER NOT NULL DEFAULT 0,
  schedule_error    TEXT,               -- 'cycle' | 'constraint_conflict' | 'missing_anchor'
  schedule_rev      INTEGER NOT NULL DEFAULT 0,    -- bumped per recompute, for SSE diffing
  committed         INTEGER,            -- §7.5 TRI-STATE, nullable on purpose:
                                        --   NULL = blank / undecided (the default)
                                        --   0    = deferred (explicitly not committed)
                                        --   1    = committed → visible on the Kanban
  committed_at      INTEGER,
  commit_sprint_id  INTEGER,            -- what it was committed to
  spawned_from_row_id INTEGER REFERENCES row(id) ON DELETE SET NULL,  -- §7.6
  spawn_template_id TEXT,               -- 'testing' | 'automation' | custom
  spawn_state       TEXT,               -- NULL | pending | partial | done | failed
  bar_color         TEXT,               -- §8.5 Gantt colour. Auto-assigned per FEAT from the
                                        -- palette; inherited by its TASK/SUBTASK descendants
  created_by        INTEGER REFERENCES app_user(id),
  updated_by        INTEGER REFERENCES app_user(id),
  locked_by         INTEGER REFERENCES app_user(id),  -- advisory edit lock (§10.6)
  locked_at         INTEGER,
  remote_updated_at INTEGER,            -- Jira fields.updated, for conflict detection
  local_rev         INTEGER NOT NULL DEFAULT 1,
  sync_state        TEXT NOT NULL DEFAULT 'local',
                    -- local | queued | syncing | synced | conflict | error
  sync_error        TEXT,
  deleted_at        INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX row_sheet_pos ON row(sheet_id, position);
CREATE INDEX row_key       ON row(issue_key);
CREATE INDEX row_parent    ON row(parent_row_id);
CREATE INDEX row_committed ON row(sheet_id, committed, stage);  -- NULLs sort first
CREATE INDEX row_spawn     ON row(spawned_from_row_id);
CREATE UNIQUE INDEX row_serial ON row(sheet_id, serial) WHERE deleted_at IS NULL;

-- cells ---------------------------------------------------------------------
CREATE TABLE cell (
  row_id      INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  field_id    INTEGER NOT NULL REFERENCES field_def(id) ON DELETE CASCADE,
  value       TEXT,                     -- JSON-encoded, shape per field kind (§5.2)
  remote_value TEXT,                    -- last value seen from Jira, for 3-way merge
  dirty       INTEGER NOT NULL DEFAULT 0,
  rev         INTEGER NOT NULL DEFAULT 1,  -- optimistic concurrency between users (§10.6)
  updated_by  INTEGER REFERENCES app_user(id),
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (row_id, field_id)
) WITHOUT ROWID;

-- labels --------------------------------------------------------------------
CREATE TABLE row_label (
  row_id     INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  pending_op TEXT,                      -- NULL | 'add' | 'remove'
  PRIMARY KEY (row_id, name)
) WITHOUT ROWID;

-- comments ------------------------------------------------------------------
CREATE TABLE comment (
  id              INTEGER PRIMARY KEY,
  row_id          INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  jira_comment_id TEXT,                 -- NULL = not yet posted
  author_name     TEXT,
  author_display  TEXT,
  body            TEXT NOT NULL,        -- Jira wiki markup (DC native, §7.3)
  body_rendered   TEXT,                 -- optional cached HTML from expand=renderedBody
  jira_created_at INTEGER,
  jira_updated_at INTEGER,
  post_state      TEXT NOT NULL DEFAULT 'synced',  -- pending | synced | error
  post_error      TEXT,
  created_at      INTEGER NOT NULL,
  UNIQUE (jira_comment_id)
);
CREATE INDEX comment_row ON comment(row_id, jira_created_at DESC);
CREATE VIRTUAL TABLE comment_fts USING fts5(body, content='comment', content_rowid='id');

-- write queue ---------------------------------------------------------------
CREATE TABLE outbox (
  id              INTEGER PRIMARY KEY,
  row_id          INTEGER REFERENCES row(id) ON DELETE CASCADE,
  sheet_id        INTEGER REFERENCES sheet(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,   -- create_issue | update_fields | transition
                                   -- labels | post_comment | set_sprint | rank
  payload         TEXT NOT NULL,   -- JSON
  idempotency_key TEXT NOT NULL UNIQUE,
  actor_user_id   INTEGER REFERENCES app_user(id),  -- whose PAT this write uses (§12.1)
  status          TEXT NOT NULL DEFAULT 'pending',  -- pending|inflight|done|failed|dead
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX outbox_ready ON outbox(status, next_attempt_at);

-- scheduling predecessors (§5.7, §7.8) -------------------------------------
-- Source of truth for the schedule. Stored by ROW ID so renumbering serials,
-- reordering, or moving a row between sheets never breaks a reference.
CREATE TABLE row_dependency (
  id             INTEGER PRIMARY KEY,
  succ_row_id    INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,  -- the dependent
  pred_row_id    INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,  -- what must happen 1st
  dep_type       TEXT NOT NULL DEFAULT 'FS',   -- FS | SS | FF | SF
  lag            REAL NOT NULL DEFAULT 0,      -- days; negative = lead/overlap
  lag_unit       TEXT NOT NULL DEFAULT 'd',    -- 'd' working | 'ed' elapsed
  cross_sheet    INTEGER NOT NULL DEFAULT 0,   -- denormalised: pred is in another sheet
  cross_workbook INTEGER NOT NULL DEFAULT 0,
  jira_link_id   TEXT,                -- set when mirrored to a Jira link (§7.8, lossy)
  mirror_state   TEXT,                -- NULL | 'pending' | 'synced' | 'skipped' | 'error'
  created_by     INTEGER REFERENCES app_user(id),
  created_at     INTEGER NOT NULL,
  UNIQUE (succ_row_id, pred_row_id, dep_type)
);
CREATE INDEX dep_succ ON row_dependency(succ_row_id);
CREATE INDEX dep_pred ON row_dependency(pred_row_id);

-- working calendar (§7.8) ---------------------------------------------------
CREATE TABLE calendar (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,
  workbook_id   INTEGER REFERENCES workbook(id) ON DELETE CASCADE,  -- NULL = global default
  working_days  TEXT NOT NULL DEFAULT '[1,2,3,4,5]',  -- JSON, ISO weekday numbers
  hours_per_day REAL NOT NULL DEFAULT 8,
  is_default    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE calendar_exception (
  calendar_id INTEGER NOT NULL REFERENCES calendar(id) ON DELETE CASCADE,
  date        TEXT NOT NULL,          -- ISO date
  working     INTEGER NOT NULL,       -- 0 = holiday, 1 = working weekend
  label       TEXT,
  PRIMARY KEY (calendar_id, date)
) WITHOUT ROWID;

-- saved Gantt views, incl. the custom global one (§8.5) ---------------------
CREATE TABLE gantt_view (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,
  scope         TEXT NOT NULL,        -- 'sheet' | 'workbook' | 'global'
  sheet_id      INTEGER REFERENCES sheet(id) ON DELETE CASCADE,     -- scope='sheet'
  workbook_ids  TEXT,                 -- JSON array; scope='workbook'|'global'
  selection     TEXT NOT NULL,        -- JSON: {levels:[], epics:[], feats:[], labels:[],
                                      --   owners:[], kpis:[], committedStates:[], jqlExtra:""}
  group_by      TEXT NOT NULL DEFAULT 'feat',   -- 'feat' | 'epic' | 'owner' | 'kpi' | 'none'
  color_by      TEXT NOT NULL DEFAULT 'feat',   -- 'feat' | 'stage' | 'owner' | 'kpi'
  zoom          TEXT NOT NULL DEFAULT 'week',
  show          TEXT NOT NULL DEFAULT '{}',     -- JSON toggles: deps, criticalPath,
                                                --   baseline, sprints, undated, slack
  baseline_id   INTEGER REFERENCES gantt_baseline(id) ON DELETE SET NULL,
  owner_user_id INTEGER REFERENCES app_user(id),  -- NULL = shared
  shared        INTEGER NOT NULL DEFAULT 0,
  position      INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- Jira issue links: mirrored dependencies + spawn links (§8.5, §7.6) --------
CREATE TABLE issue_link (
  id              INTEGER PRIMARY KEY,
  jira_link_id    TEXT UNIQUE,         -- NULL while pending creation
  link_type       TEXT NOT NULL,       -- 'Blocks', 'Tested By', 'Relates', …
  inward_issue_id  TEXT NOT NULL,      -- the blocked / target issue
  outward_issue_id TEXT NOT NULL,      -- the blocker / source issue
  inward_row_id    INTEGER REFERENCES row(id) ON DELETE SET NULL,
  outward_row_id   INTEGER REFERENCES row(id) ON DELETE SET NULL,
  is_dependency   INTEGER NOT NULL DEFAULT 0,  -- participates in the Gantt graph
  pending_op      TEXT,                -- NULL | 'create' | 'delete'
  fetched_at      INTEGER,
  UNIQUE (link_type, inward_issue_id, outward_issue_id)
);
CREATE INDEX issue_link_rows ON issue_link(outward_row_id, inward_row_id);

-- Gantt baselines (§8.5) — local snapshots, never pushed ---------------------
CREATE TABLE gantt_baseline (
  id         INTEGER PRIMARY KEY,
  sheet_id   INTEGER NOT NULL REFERENCES sheet(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,            -- 'Sprint 23 start', 'Q1 commit'
  taken_by   INTEGER REFERENCES app_user(id),
  taken_at   INTEGER NOT NULL
);
CREATE TABLE gantt_baseline_item (
  baseline_id INTEGER NOT NULL REFERENCES gantt_baseline(id) ON DELETE CASCADE,
  row_id      INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  issue_key   TEXT,
  start_date  TEXT, end_date TEXT,     -- ISO dates as snapshotted
  stage       TEXT,
  PRIMARY KEY (baseline_id, row_id)
) WITHOUT ROWID;

-- auto-spawn ledger (§7.6) — the duplicate guard ----------------------------
CREATE TABLE spawn_record (
  id                INTEGER PRIMARY KEY,
  source_row_id     INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  source_issue_id   TEXT NOT NULL,     -- keyed on Jira id, not row id (survives relink)
  template_id       TEXT NOT NULL,     -- 'testing' | 'automation' | custom
  created_row_id    INTEGER REFERENCES row(id) ON DELETE SET NULL,
  created_issue_key TEXT,
  status            TEXT NOT NULL,     -- pending|inflight|done|failed|skipped
  skip_reason       TEXT,              -- 'already_exists'|'user_declined'|'remote_transition'
  error             TEXT,
  trigger_source    TEXT NOT NULL,     -- 'local_transition'|'remote_sync'|'manual'
  actor_user_id     INTEGER REFERENCES app_user(id),  -- whose PAT created them
  created_at        INTEGER NOT NULL,
  UNIQUE (source_issue_id, template_id)   -- ← hard guarantee: never two of the same follow-up
);

-- commit ledger (§7.5) — commit-vs-delivered reporting -----------------------
CREATE TABLE commit_log (
  id         INTEGER PRIMARY KEY,
  row_id     INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  op         TEXT NOT NULL,            -- 'commit' | 'defer' | 'clear'
  actor_user_id INTEGER REFERENCES app_user(id),
  sprint_id  INTEGER,
  stage_at   TEXT,                     -- stage when the op happened
  reason     TEXT,
  at         INTEGER NOT NULL
);
CREATE INDEX commit_log_row ON commit_log(row_id, at DESC);

-- board views ---------------------------------------------------------------
CREATE TABLE board_view (
  id          INTEGER PRIMARY KEY,
  workbook_id INTEGER NOT NULL REFERENCES workbook(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  owner_user_id INTEGER REFERENCES app_user(id),  -- NULL = shared with the workbook
  shared      INTEGER NOT NULL DEFAULT 0,
  filters     TEXT NOT NULL,  -- JSON: {labels:[], owners:[], kpis:[], sprintIds:[], sheetIds:[], jqlExtra:""}
  group_by    TEXT NOT NULL DEFAULT 'stage',   -- 'stage' | 'board_column' | 'assignee' | 'kpi'
  swimlane_by TEXT,                             -- NULL | 'epic' | 'owner' | 'feat'
  position    INTEGER NOT NULL
);

-- jira metadata caches (TTL-refreshed; safe to drop) -------------------------
CREATE TABLE jira_field_cache      (field_id TEXT PRIMARY KEY, name TEXT, custom INTEGER, schema TEXT, fetched_at INTEGER);
CREATE TABLE jira_createmeta_cache (project_key TEXT, issuetype_id TEXT, meta TEXT, fetched_at INTEGER, PRIMARY KEY (project_key, issuetype_id));
CREATE TABLE jira_transition_cache (issue_key TEXT PRIMARY KEY, transitions TEXT, fetched_at INTEGER);
CREATE TABLE jira_user_cache       (name TEXT PRIMARY KEY, display_name TEXT, email TEXT, avatar_url TEXT, active INTEGER, fetched_at INTEGER);
CREATE TABLE jira_sprint_cache     (id INTEGER PRIMARY KEY, board_id INTEGER, name TEXT, state TEXT, start_date INTEGER, end_date INTEGER, fetched_at INTEGER);
CREATE TABLE jira_status_cache     (id TEXT PRIMARY KEY, name TEXT, category TEXT, fetched_at INTEGER);

-- audit ---------------------------------------------------------------------
CREATE TABLE sync_log (
  id INTEGER PRIMARY KEY, scope TEXT, target TEXT, direction TEXT,
  http_method TEXT, http_path TEXT, http_status INTEGER,
  started_at INTEGER, finished_at INTEGER, outcome TEXT, error TEXT
);
```

### 4.2 Durability
- Every user edit commits inside a transaction before the UI acks — a crash mid-edit loses nothing.
- `VACUUM` + `wal_checkpoint(TRUNCATE)` on a weekly timer.
- **Backup:** `VACUUM INTO '~/.jirasheets/backups/data-<ts>.db'` before each migration and on demand from Settings; last 10 kept.
- Cache tables are rebuildable; a corrupt-cache recovery path drops and refetches rather than failing the app.

---

## 5. Field system (the flexibility layer)

### 5.1 Field kinds

| kind | editor | Jira-mappable to |
|---|---|---|
| `text` | inline input | `summary`, string customfields, `labels`(single) |
| `longtext` | expanding popover | `description`, textarea customfields |
| `number` | numeric input, format in config | number customfields, `timeoriginalestimate` |
| `date` | date picker | `duedate`, date customfields |
| `datetime` | date+time picker | datetime customfields |
| `select` | dropdown, colored chips | `priority`, option customfields, `issuetype` |
| `multiselect` | multi-chip dropdown | multi-option / checkbox customfields, `components`, `versions` |
| `user` | user picker (typeahead → Jira) | `assignee`, `reporter`, user-picker customfields |
| `multiuser` | multi user picker | multi-user-picker customfields |
| `url` | link cell, shows favicon + title | url customfields |
| `links` | multi-link editor; typed rows (Gerrit / design / PR / test) | Jira **remote issue links** (native), or a url/text customfield |
| `commit` | tri-state chip — blank / ○ Deferred / ✓ Committed | a Jira label (2 states), a 3-option select customfield, or local-only (§7.5) |
| `stage` | pipeline stage picker, drives transitions | `status` (read) + transitions (write), §7.1 |
| `serial` | read-only row number, the handle you type in Predecessors | — (display only, §5.7) |
| `duration` *(sched)* | `5d` / `3ed` / `0` for a milestone | a number customfield, or local-only |
| `predecessors` | token editor: `12FS+2d, UA!7, PROJ-461SS` | mirrored to Jira `Blocks` links, lossily (§7.8) |
| `computed_date` | read-only date written by the engine | the Start / End date mappings (§7.8) |
| `slack` | read-only days of float | — (computed, §7.8) |
| `checkbox` | checkbox | single-checkbox customfields |
| `labels` | label chips w/ autocomplete | `labels` (special-cased, §7.2) |
| `sprint` | sprint picker from board | sprint customfield |
| `duration` | `3d 4h` parser | `timetracking`, number customfields |
| `readonly` | display-only | `status`, `created`, `updated`, `key`, `resolution` |
| `rollup` | computed | — (local only, §5.4) |

### 5.2 Cell value encoding

`cell.value` is JSON. One canonical shape per kind, so the Jira adapter is a pure function of `(kind, value, jira_schema)`:

```jsonc
text/longtext/url  "design doc text"
number             42.5
date               "2026-03-14"              // ISO date, no tz
datetime           "2026-03-14T09:30:00+05:30"
select             { "id": "10001", "value": "High" }
multiselect        [ { "id": "10001", "value": "High" } ]
user               { "name": "rkumar", "displayName": "R Kumar" }   // DC uses `name`
multiuser          [ { "name": "rkumar", … } ]
checkbox           true
labels             [ "platform", "q1-goal" ]
links              [ { "type": "gerrit", "url": "https://gerrit…/c/4821",
                       "title": "Add OIDC shim", "jiraGlobalId": "gerrit=4821" } ]
commit             { "committed": true,  "at": 1764633600, "sprintId": 412 }  // committed
                   { "committed": false, "at": 1764633600 }                  // deferred
                   null                                                      // blank
stage              { "id": "testing_pending", "statusId": "10004", "blocked": false }
sprint             { "id": 412, "name": "Sprint 23" }
duration           { "seconds": 115200, "display": "4d" }
```

> **DC detail:** user references use `name` (username), not Cloud's `accountId`. The adapter must emit `{"name": "rkumar"}`.

### 5.3 Defining a column — the user flow

`+` at the right edge of the header row opens the **Add column** panel, two tabs:

**Tab 1 — From Jira.** Searchable list of every field in the instance, pulled from `GET /rest/api/2/field` and narrowed to fields actually available on this project+issuetype via `createmeta`. Each entry shows name, `customfield_xxxxx` id, inferred kind, and whether it is required on create. Picking one pre-fills label/kind/options and sets `jira_field_id`. Fields present on the instance but *not* on the project's screen are shown greyed with "not on this project's create screen" — selectable as read-only.

**Tab 2 — Local only.** Name it, choose a kind, configure options. `jira_field_id` stays `NULL`; the value lives only in SQLite and never pushes. This is how `Design doc`, `Co-owner`, or any sheet-only annotation works when Jira has no such field.

Either way the column is written to `field_def` with:
- **scope** — `global` (all sheets in the workbook, your "global fields" requirement), `level` (only FEAT rows, or only TASK rows), or `sheet` (this tab only).
- **levels** — which of `epic`/`feat`/`task` the column applies to. The EPIC-level values render in the sheet's header strip (§6.2), not as a grid row.
- **required_on_create** — listed levels cannot be pushed to Jira until the cell is non-empty; the *Create in Jira* button shows a tooltip naming what's missing.

Columns are reorderable by header drag, resizable, hideable, and freezable. A **Field library** screen lists all `field_def`s across workbooks and offers *Copy to workbook…* so a field set can be reused on a new project.

### 5.4 Seeded defaults

Every new workbook is seeded with this column set, in this order:

| Column | kind | Default Jira mapping | Notes |
|---|---|---|---|
| `Summary` | text | `summary` | required, frozen, editable on every level (§5.5) |
| `Key` | readonly | `key` | hyperlinks to Jira |
| `Description` | longtext | `description` | wiki markup, hidden by default, ⤢ to expand (§5.5) |
| `Stage` | stage | `status` + transitions | the six-stage dropdown (§7.1) |
| **`Priority`** | select | `priority` | options + colors from `GET /rest/api/2/priority` |
| **`KPI alignment`** | multiselect | `__TODO_CF_KPI__`, else local-only | §5.6 — which org KPI/OKR this serves |
| **`Owner`** | user | `assignee` | remappable to a custom user-picker if one exists |
| **`Co-owner`** | user | auto-matched custom field, else local-only | |
| **`Reviewer`** | user | auto-matched custom field, else local-only | the §7.6 templates default testing/automation owner to this |
| **`Start date`** | date | auto-matched, else local-only | the ETA pair (§6.5) |
| **`End date`** | date | `duedate` if unmapped elsewhere | the ETA pair; gate and rollups read this |
| `Commit` | commit | `committed` label | §7.5 — gates board visibility |
| `Links` | links | Jira remote issue links | Gerrit / design / PR / test — feeds the §7.4 close gate |
| `Labels` | labels | `labels` | §7.2 |
| `Sprint` | sprint | detected sprint field | §6.3 |
| `Comments` | readonly | — | count badge, opens the drawer |

The seven bolded columns are the defaults you asked for. Setup auto-maps `Owner → assignee` and `Priority → priority`, then fuzzy-matches `Co-owner`, `Reviewer`, `Start date`, `End date` against discovered Jira fields and shows the **proposed mapping for confirmation before anything is written**. Anything it cannot match is created local-only rather than silently dropped.

**This set is a starting point, not a fixture.** Every seeded column can be renamed, retyped, remapped to a different Jira field, reordered, hidden, frozen, scoped to specific levels, or deleted outright — same controls as a user-created column (§5.3). A **Reset to defaults** action in Workbook settings restores the table above without touching cell data, and a **Save as template** action stores the current column set so the next workbook starts from your layout instead of this one. Templates are what make "give me defaults *and* full customization" coexist: the defaults are just the built-in template.

`rollup` fields are local computed columns over child rows — `count`, `sum`, `min`, `max`, `% done` — e.g. a FEAT row showing `3/7 tasks done`. Recomputed on child change, never pushed.

### 5.5 Editing summary and description — every item, every level

Summary and description are editable on **EPIC, FEAT, TASK and SUBTASK alike**, from three places: the grid cell, the row's ⋮ menu (§8.2), and the detail drawer. The epic's live in its header strip.

- **Summary** — inline edit in the cell. `Enter` commits locally, `Esc` reverts, `Alt+Enter` inserts a newline for display wrapping. Pushes `fields.summary` (§6.5 scope `summary`). Renaming an epic offers to rename its sheet tab, and renaming a tab offers to push the epic summary — in both directions, as an offer, never silently.
- **Description** — the cell shows a single-line preview with a **⤢**; clicking opens a full editor popover (or the drawer for long content). Pushes `fields.description`.
- **Editor** — plain-text **Jira wiki markup**, DC's native format, with a toolbar for bold / italic / `{{code}}` / `{code}` block / link / bullet / numbered / heading / `{panel}` / `{quote}` / table, a live preview toggle rendered through `expand=renderedBody`, `@` → `[~username]` mention typeahead, and issue-key autolinking.
- **Markdown paste is converted** to wiki markup — headings, lists, fenced code, links, bold/italic, tables — because everyone drafts in Markdown now and pasting it raw into Jira produces garbage.
- **Bulk find-and-replace** across the summaries and descriptions in a sheet, with a preview of every affected row before anything is queued, pushed as individual per-row updates through the outbox.
- Both fields are conflict-tracked (§10.4). A description conflict shows a **line diff** of yours vs Jira's, not an opaque blob swap, because losing a paragraph of someone else's spec text is the kind of mistake that never gets noticed in time.

### 5.6 KPI alignment

A seeded `multiselect` column that ties each item to the organisational KPI or OKR it serves — the answer to "why is this on the board at all".

```jsonc
// field_def.config for KPI alignment
{ "options": [
    { "id": "kpi_latency",   "label": "P99 latency < 200ms", "color": "blue"  },
    { "id": "kpi_uptime",    "label": "99.95% uptime",       "color": "green" },
    { "id": "kpi_onboard",   "label": "Onboarding < 5 min",  "color": "purple"},
    { "id": "kpi_cost",      "label": "Infra cost −15%",     "color": "amber" },
    { "id": "kpi_techdebt",  "label": "Tech debt paydown",   "color": "grey"  }
    // __TODO_KPI_OPTIONS__ — replace with your real KPI set
  ],
  "allow_multiple": true,
  "require_on_commit": false,   // true = cannot commit (§7.5) without a KPI
  "weights": false              // true = each selection carries a 0–100 weight
}
```

- **Mapping** — if a Jira custom field for this exists, map to it and the board can filter server-side in JQL; if not, it stays local-only (same tradeoff table as §7.5). The option list is editable in the column config, or imported from a pasted list.
- **Rollups** — the epic header shows the KPI mix of its committed work (`latency 40% · uptime 35% · tech debt 25%`), computed over committed rows only, so it reflects what is actually being worked on rather than the whole backlog.
- **Board** — KPI is a filter pill and a **swimlane** option, which turns the board into a per-KPI view in one click.
- **`require_on_commit`** — optionally make KPI alignment mandatory to commit a row, enforced by the same mechanism as the close gate (§7.4). Off by default; turning it on is how you stop uncommitted-to-anything work reaching the board.
- **Export** — the board XLSX pivot gains a KPI × stage tab, and the workbook `_Summary` tab gains committed-effort-by-KPI. This is the slide people actually ask for at the end of a sprint.

---

### 5.7 Scheduling columns — Smartsheet-style rows

Each row carries the columns a planner expects, and the three that matter together are **Serial #**, **Duration**, and **Predecessors**: you type a predecessor's row number and a number of days, and the dates fall out.

| Column | kind | Example | Notes |
|---|---|---|---|
| **`#`** (Serial) | `serial` | `7` | Read-only row number within the sheet, shown in the leftmost gutter. The handle you reference in Predecessors. |
| **`Predecessors`** | `predecessors` | `6FS+2d, UA!12, PROJ-461` | What must happen first. Multiple, comma-separated. Cross-sheet and cross-FEAT (below). |
| **`Duration`** | `duration` | `5d`, `3ed`, `0` | Working days by default; `ed` for elapsed (calendar) days; `0` makes it a milestone. |
| **`Start date`** | date / `computed_date` | `2026-02-04` | Typed, or computed from predecessors. |
| **`End date`** | `computed_date` | `2026-02-10` | **Computed = Start + Duration**, honouring the working calendar. Read-only while auto-scheduled. |
| `Slack` | `slack` | `0d` | Float before this row delays the epic. `0` = on the critical path. |
| `Mode` | select | auto / manual | Whether the engine owns this row's dates (§7.8). |

**End date is derived, inclusively.** Start Mon + `5d` ends Fri, not the following Monday — a 1-day task starts and ends the same day. Inclusive counting is what every planning tool does and what people mean by "five days", so the engine commits to it rather than leaving it ambiguous. With `duration_unit: 'ed'` the same arithmetic runs over calendar days, weekends included.

Any two of Start / Duration / End determine the third. Edit Duration and End moves; edit End and Duration recomputes; edit Start on an `asap` row and it becomes `manual` with a prompt saying so, because silently pinning a row is how a schedule stops recalculating without anyone noticing.

#### Predecessor syntax

```
6               row 6 in this sheet, finish-to-start, no lag   (the common case)
6FS+2d          finish-to-start with a 2 working-day lag
6SS             start-to-start — both begin together
6FF-1d          finish-to-finish, 1 day lead
UA!12           row 12 in the sheet whose short code is UA     ← across sheets
PROJ-461        by Jira issue key — unambiguous anywhere       ← across sheets and workbooks
F-1             by the row's own key label, when it has one
```

The editor is a token field with typeahead: type a number and it previews `6 · Build OIDC shim`; type text and it searches summaries across the workbook; paste a Jira key and it resolves. Each token renders as a chip showing the target's summary, so `12FS+2d` is never a bare number you have to go look up. Invalid tokens stay visible in red with the reason (*no row 99 in this sheet*) rather than being dropped.

#### The serial-number trap, and how it's avoided

Serial numbers are positional — insert a row at the top and everything below renumbers. If dependencies were *stored* as serials, every insert would silently repoint them to the wrong rows. So:

> **Dependencies are stored by row id (`row_dependency`), never by serial.** Serials are a display and input convenience, recomputed as a dense rank over `position` after any insert, move, or delete.

Which means: inserting a row renumbers the gutter and the Predecessors chips re-render with new numbers, while every dependency still points at exactly the row you chose. Moving a row between FEATs or even between sheets keeps its dependencies intact — the token simply switches from `12` to `UA!12` because the target is now cross-sheet. This is the one place where copying Smartsheet's model literally would have been a bug.

Copy/paste and fill-down translate predecessor references the way a spreadsheet translates relative formulas: pasting a block that depends internally keeps the dependencies internal to the copy, while references pointing outside the block stay absolute. The paste preview says which it did.

#### Cross-sheet and cross-FEAT dependencies

A predecessor can live anywhere: another FEAT in the same epic, another epic entirely, or another workbook. The scheduling graph is **workbook-wide by default and cross-workbook when such a link exists** — it is not per-sheet, because a per-sheet graph cannot express "Billing v2 can't start until Unified Auth ships", which is exactly the dependency people care about.

That power has one sharp edge, handled explicitly in §7.8: dragging a date in one epic can shift rows in another. The app never does that silently — it previews *"12 rows across 2 other epics will move"* with the list, and waits.

---

## 6. Jira Data Center integration

### 6.1 Identity, accounts, and the service token

Two separate things, deliberately decoupled:

| | |
|---|---|
| **Who you are in the app** | an app account — admin-created local login, or SSO. Decides what you may do *here*. |
| **What talks to Jira** | **one service PAT, supplied by you at install**, used for every Jira call the app makes. |

#### The service PAT

You provide it once during installation and can update it any time in the admin dashboard (§8.8) — no redeploy, no file edit, no restart.

- **Install:** the first-run wizard asks for `Base URL` + PAT, verifies with `GET /rest/api/2/myself` and `GET /rest/api/2/serverInfo`, and writes the encrypted token plus `jira_server`. Alternatively supply `JIRASHEETS_JIRA_PAT` as an env var on first boot and the wizard consumes it, so an automated install needs no interactive step. The env var is read once and never again — the database is the source of truth after that.
- **Rotation:** admin dashboard → **Jira connection** → paste a new token → **Verify & save**. The new token is validated *before* the old one is replaced, so a bad paste cannot take the app offline. Every rotation appends to `credential_rotation` (fingerprints and actor, never the token). Expiry is tracked and surfaced as a dashboard banner from 14 days out, since a silently expired PAT would stall every write in the app at once.
- **Health:** a **Test connection** action reports reachability, Jira version, the PAT's own display name, expiry, and the effective permissions per project from `GET /rest/api/2/mypermissions?projectKey=…`. A 401 puts the app into a clearly-labelled read-only mode rather than failing each action individually.

#### The consequence worth knowing up front

Because one token does all the writing, **Jira will attribute every change to the PAT's owner — you.** Someone else moves a task to Done in this app, and Jira's history, the issue's "updated by", and the watcher notifications all say your name. That is inherent to a single service credential, not something the spec can design away. It matters most for comments, where authorship is the content.

Three mitigations, all specced in:

1. **Comments carry the real author.** A comment posted by A. Sharma is prefixed `*A. Sharma* (via JiraSheets):` — configurable template, on by default. Without this, comment threads in Jira become unreadable.
2. **The app's own audit trail is authoritative.** `audit_log`, `commit_log`, `spawn_record.actor_user_id` and `outbox.actor_user_id` record the true actor for every action. "Who moved this to Done" is answerable here even though Jira can't answer it.
3. **Optional change footer.** Field updates can append a one-line `h6. changed by A. Sharma via JiraSheets` to the description, off by default because it clutters the field.

If attribution in Jira itself turns out to matter more than the convenience of one token, the per-user-PAT variant is a contained change: `service_credential` becomes per-user, `outbox.actor_user_id` already picks the right token, and the three-layer authorization in §12.1 gains Jira permissions as a real backstop. The adapter and UI are unaffected. Noted in §16 as an open question rather than silently foreclosed.

#### App users — identification, not authentication (v1)

Login is out of scope for now, so be clear-eyed about what that means: **anyone who can reach the URL can act on your Jira through your PAT.** The app therefore relies on the network, not on itself, for access control. Deploy it on the internal network only, and put it behind your reverse proxy's existing auth (SSO header, basic auth, VPN-only, or an IP allowlist) if you want a real gate — those take minutes and the app needs no changes to work behind them.

Two things *are* protected, because they are the parts where "anyone" is unacceptable:

- **The admin dashboard** (§8.8) requires an admin passphrase, set at install via `JIRASHEETS_ADMIN_PASSWORD` (argon2id-hashed, changeable in the dashboard). It holds the Jira PAT, the KPI and label catalogs, and the spawn rules, so it is gated even when nothing else is.
- **The PAT itself** is never readable back through any route at any level (§6.1 above).

**Identification** gives the multi-user features their meaning without a password: on first visit a user picks their name from the admin-maintained people list, which is stored in a long-lived cookie and resolves to an `app_user` row. That is enough for everything the team actually needs — presence and cell cursors (§10.6), per-author dirty-change colors, "my items" filters, the Owner / Co-owner / Reviewer pickers via the Jira-username mapping, and a truthful `audit_log` of who did what. It is *not* a security boundary, and the app says so plainly in the dashboard rather than implying otherwise: a user can pick a different name, so treat the audit trail as a cooperative record, not forensic evidence.

Admins manage the people list in §8.8: add a person (display name + **Jira username mapping**), deactivate, or bulk-match names against `GET /rest/api/2/user/search`. The Jira mapping is not credentials — it is how the app knows app user `asharma` is Jira user `asharma`, which is what makes owner pickers and the board's owner filter (§8.4) work. An unmapped person simply can't be selected as an owner until it is set.

**Deferred to M12, seams already present:** `app_user` carries `password_hash`, `sso_subject`, `invite_token_hash` and lockout columns; `session` is a real session table; `workbook_member` holds roles. Turning on real accounts later means enabling enforcement on routes that already receive an actor — not reshaping the schema or the UI.

Request headers from the backend:
```
Authorization: Bearer <service PAT>    # or Basic base64(user:pass)
Accept: application/json
Content-Type: application/json
X-Atlassian-Token: no-check            # sent on multipart/XSRF-sensitive calls
User-Agent: JiraSheets/1.0
```

**The token never reaches the browser, and no non-admin can read it back.** It is envelope-encrypted at rest: a DEK encrypts the token with AES-256-GCM, and the DEK is wrapped by a server KEK from `JIRASHEETS_KEK` (env) or a KMS. Plaintext exists only in process memory for the duration of one outbound Jira request, then is zeroed. SQLite holds ciphertext only, so a stolen database file yields nothing without the KEK — which is exactly why the KEK must not live on the database volume. The admin UI shows only `token_fingerprint` and the resolved Jira display name; there is **no read-back endpoint for the token at any role**, because a write-only secret cannot be exfiltrated through the app.

All logging passes through a redactor that masks `Authorization` headers and anything matching the PAT shape. The §8.7 log viewer shows redacted requests only; members see their own actions, admins see all.

### 6.2 Endpoint surface

| Purpose | Call |
|---|---|
| Verify / whoami | `GET /rest/api/2/myself` |
| Server version | `GET /rest/api/2/serverInfo` |
| Projects | `GET /rest/api/2/project` |
| All fields (+custom ids) | `GET /rest/api/2/field` |
| Create screen fields | `GET /rest/api/2/issue/createmeta?projectKeys=K&issuetypeIds=…&expand=projects.issuetypes.fields` |
| Statuses per type | `GET /rest/api/2/project/{key}/statuses` |
| User typeahead | `GET /rest/api/2/user/search?username=…` (DC) / `…/user/picker?query=` |
| Create issue | `POST /rest/api/2/issue` |
| Bulk create | `POST /rest/api/2/issue/bulk` (≤50) |
| Read issue | `GET /rest/api/2/issue/{key}?fields=…&expand=changelog,renderedFields` |
| Update fields | `PUT /rest/api/2/issue/{key}` |
| Transitions available | `GET /rest/api/2/issue/{key}/transitions?expand=transitions.fields` |
| Do transition | `POST /rest/api/2/issue/{key}/transitions` |
| Comments | `GET /rest/api/2/issue/{key}/comment?orderBy=-created&maxResults=50&expand=renderedBody` |
| Add comment | `POST /rest/api/2/issue/{key}/comment` |
| Bulk query | `POST /rest/api/2/search` — `{jql, fields[], startAt, maxResults:100}` |
| Boards | `GET /rest/agile/1.0/board?projectKeyOrId=K` |
| Board columns | `GET /rest/agile/1.0/board/{id}/configuration` |
| Sprints | `GET /rest/agile/1.0/board/{id}/sprint?state=active,future` |
| Move to sprint | `POST /rest/agile/1.0/sprint/{sprintId}/issue` — `{issues:["K-1"]}` |
| Backlog | `POST /rest/agile/1.0/backlog/issue` |
| Rank | `PUT /rest/agile/1.0/issue/rank` — `{issues, rankBeforeIssue \| rankAfterIssue}` |

> DC uses classic `startAt`/`maxResults`/`total` pagination throughout. (Cloud's `nextPageToken` search migration does not apply here.)

### 6.3 Schema discovery

On workbook creation, and on **Re-detect Jira schema**, fetch `GET /rest/api/2/field` and resolve the special fields by `schema.custom` rather than by hardcoded ids (ids differ per instance):

| Role | Match on `schema.custom` |
|---|---|
| Epic Link | `com.pyxis.greenhopper.jira:gh-epic-link` |
| Epic Name | `com.pyxis.greenhopper.jira:gh-epic-label` |
| Sprint | `com.pyxis.greenhopper.jira:gh-sprint` |
| Epic Status | `com.pyxis.greenhopper.jira:gh-epic-status` |
| Flagged | `…customfieldtypes:multicheckboxes` named `Flagged` |
| Story Points | `…:float` named `Story Points` / `Story point estimate` |

If Epic Link is absent the project is likely next-gen/team-managed; fall back to `fields.parent` and record `epic_parent_mode: "parent"` in the hierarchy map. Results cached in `jira_field_cache` with a 24h TTL.

### 6.4 Create payload composition — **the parent/sprint rules**

This is your "when creating a FEAT post the epic; when creating a TASK post epic *and* sprint" requirement, made explicit.

**Creating an EPIC** (from a sheet with no `epic_issue_key`):
```jsonc
POST /rest/api/2/issue
{ "fields": {
    "project":   { "key": "PROJ" },
    "issuetype": { "id": "<hierarchy_map.epic.issuetype_id>" },
    "summary":   "<sheet.name>",
    "<epic_name_field>": "<sheet.name>",     // MANDATORY for Epics in Jira DC classic
    …mapped epic-level field_defs
}}
```

**Creating a FEAT** under a sheet:
```jsonc
{ "fields": {
    "project":   { "key": "PROJ" },
    "issuetype": { "id": "<feat.issuetype_id>" },
    "summary":   "<row.summary>",
    "<epic_link_field>": "PROJ-123",          // ← the sheet's epic key, always posted
    "<sprint_field>":    412,                 // if the FEAT row has a sprint
    …mapped feat-level field_defs
}}
```

**Creating a TASK** under a FEAT — `mode: "sibling"` (default):
```jsonc
{ "fields": {
    "project":   { "key": "PROJ" },
    "issuetype": { "id": "<task.issuetype_id>" },
    "summary":   "<row.summary>",
    "<epic_link_field>": "PROJ-123",          // ← epic, always posted
    "<sprint_field>":    412,                 // ← sprint, always posted (sheet default
                                              //    or workbook default if row is empty)
    …mapped task-level field_defs
}}
```

`mode: "subtask"` instead posts `"parent": { "key": "PROJ-124" }` and **omits** Epic Link and Sprint — Jira derives both from the parent and rejects them on sub-tasks.

**Creating a SUBTASK** under a TASK (the fourth level, `+ Add subtask` on any task row):
```jsonc
{ "fields": {
    "project":   { "key": "PROJ" },
    "issuetype": { "id": "<subtask.issuetype_id>" },   // MUST be a type with subtask:true
    "summary":   "<row.summary>",
    "parent":    { "key": "PROJ-456" },       // ← the TASK key; the only parentage posted
    …mapped subtask-level field_defs
    // Epic Link and Sprint are deliberately omitted — Jira inherits both from the parent
    // and returns 400 if you send them on a sub-task.
}}
```
Validation at setup confirms the configured subtask issue type actually reports `subtask: true` in `createmeta`; if the project has no sub-task type enabled, the `+ Add subtask` action is hidden with an explanatory tooltip rather than failing at create time. Sub-task rows inherit the parent's epic for display and cannot be reparented across FEATs without a Jira move operation (offered as *Move in Jira*, which is `PUT /rest/api/2/issue/{key}` with a new `parent`).

**Hard ordering rule:** a child can never be created before its parent exists in Jira. The create action on a FEAT/TASK whose ancestor is unlinked offers *Create epic + 2 parents too* and enqueues the chain in dependency order. The outbox enforces this with a `depends_on` edge; a failed parent marks descendants `blocked`, never orphan-creates.

**Pre-flight validation.** Before any create, diff the composed payload against cached `createmeta` for that issue type:
- drop keys not on the create screen (and warn, naming them) rather than eating a 400;
- block and name any `required: true` field that is empty;
- validate allowed values for select/option fields against `allowedValues`.

**Attaching an existing issue** instead: paste `PROJ-456` into the Key cell (or the *Link existing* action). Backend `GET`s the issue, verifies project and issue type match the level's mapping (warn + allow override on mismatch), writes `issue_key`/`issue_id`, pulls all mapped fields into cells, sets `sync_state='synced'`, and — if its Epic Link does not match the sheet's epic — offers *Reparent in Jira* or *Keep as-is*. Pasting a full browse URL works too; the key is extracted.

### 6.5 Updates and the push model

**Default is manual push.** Editing a cell commits to SQLite and marks `cell.dirty = 1`; it does **not** call Jira. Nothing reaches your tracker until you push. This is the spreadsheet mental model — type freely, review, then commit — and it means a mistyped summary or a fat-fingered date is a local undo, not an issue-history entry everyone sees.

```jsonc
// Settings → Sync → Push mode
{ "push_mode": "manual",        // manual (default) | auto | hybrid
  "auto_debounce_ms": 1500,     // auto / hybrid only
  "hybrid_auto_kinds": ["stage","labels","commit"],  // these push immediately,
                                                     // text and dates wait for a push
  "confirm_push_over": 20 }     // preflight dialog when a push touches more than N rows
```

#### Dirty tracking
A dirty cell gets a corner wedge (Sheets-style) and the row gets a **⇧ n** push badge counting pending field changes. The sheet toolbar and the workbook rail aggregate the same count, so you always know how much is unpushed. Dirty state is in SQLite (§4), so closing the tab or restarting loses nothing.

#### Scoped pushes
Every push resolves to a composed `PUT /rest/api/2/issue/{key}` over a chosen **field subset**, so the row's other pending edits are left alone:

| Scope | Sends |
|---|---|
| `summary` | `fields.summary` |
| `clear` | `null` for the named fields — see "Clearing a cell" below |
| `description` | `fields.description` (wiki markup) |
| `eta` | the Start date and End date mappings, as one call |
| `fields` | every dirty mapped cell on the row, coalesced into one call |
| `stage` | **not** a PUT — a transition, §7.1 |
| `labels` | **not** a PUT — a delta update, §7.2 |
| `comment` | **not** a PUT — a comment POST, §7.3 |
| `commit` | the label or field write, §7.5 |
| `all` | everything above, in a safe order: fields → labels → commit → comment → transition last (so the close gate sees the final field state) |

Local-only cells are committed to SQLite and never pushed. `status` is **never** sent in a PUT — stage changes always go through transitions (§7.1).

#### Clearing a cell
`Delete` / `Backspace` on a selected cell or range empties it, as in any spreadsheet — and empty is a real, pushable value, not a no-op. On push, a cleared mapped field sends **`null`**, which is what Jira DC requires to unset a field; sending `""` leaves a text field holding an empty string and silently fails on dates, users and selects. The adapter therefore maps "blank" to `null` per field kind rather than per value, so clearing a date and clearing a user picker both do the right thing.

Three guards, because clearing is the easiest destructive edit to make by accident:
- `required_on_create` fields (§5.3) and `summary` cannot be cleared on a linked row — Jira rejects an empty summary, so the app blocks it with that reason instead of queueing a doomed write.
- Clearing a range of more than 20 cells asks for confirmation naming the count and the columns.
- A cleared cell is dirty like any other edit, shows in the §6.6 push preflight as `→ (cleared)`, and is undoable with `⌘Z` before *and* after pushing (the compensating write restores the previous value).

#### Payload preview
Any push offers **Preview payload** — the exact JSON body, endpoint, and method that will be sent, next to the current remote values. For a first-time setup against an unfamiliar workflow this is the fastest way to find a mismatched custom field id, and it costs nothing to look.

`push_mode: "auto"` restores the debounced behaviour for anyone who wants it: dirty cells coalesce into one call per row after `auto_debounce_ms`. The push buttons remain, and simply have nothing pending to send.

### 6.6 Push scopes: row, epic, board

Three push surfaces, same engine (§10.3 outbox) underneath.

**1 — Per row.** A **⇧ Push** button in the row's action gutter, enabled only when the row is dirty, badged with the pending-change count. One click sends scope `all` for that row. `⌘↵` pushes the focused row from the keyboard.

**2 — Per epic (whole sheet).** **⇧ Push all** in the sheet toolbar, badged with the sheet's total pending changes. It opens a **preflight panel** before anything is sent:

```
Push all — Unified Auth (PROJ-123)                        12 changes · 7 rows
─────────────────────────────────────────────────────────────────────────────
☑ PROJ-123  epic      summary          "Unified Auth" → "Unified Auth (SSO)"
☑ PROJ-456  F-1       end_date         2026-03-14 → 2026-03-28
☑ PROJ-456  F-1       description      (edited, 412 chars)              [diff]
☑ —         T-new     CREATE           Task · "Session store cleanup"
☑ PROJ-461  T-5       stage            In progress → Done        🔒 gate: 1 unmet
☐ PROJ-462  T-6       labels           +automation −wip
─────────────────────────────────────────────────────────────────────────────
⚠ 1 row will be skipped: T-5 fails the close gate (no Gerrit link)
                                     [Preview payloads]  [Cancel]  [Push 11]
```

Per-row and per-field checkboxes, a diff view for long text, gate and validation problems surfaced **before** the first request, and creates ordered parent-before-child (§6.4). Running shows SSE progress (`7/11`), then a result summary: pushed, skipped, failed — with Jira's own error text per failure and a *Retry failed* action. Nothing is sent for an unchecked line.

**3 — On the Kanban board.** Each card carries the same **⇧** affordance in its footer when dirty (typical case: you dragged it to a new column with `push_mode: manual`, or edited inline). The board toolbar has **⇧ Push visible**, which pushes every dirty card **in the current filter** — the filter is restated in the confirm dialog (`18 committed cards in Sprint 23`) so a narrow view can never quietly push the whole project. Drag-to-column with `push_mode: auto` or `hybrid` transitions immediately as before; with `manual` the card shows the pending stage change as a ghost chip until pushed.

**Workbook-level** `⇧ Push everything` exists in the workbook rail for completeness, always behind the preflight panel, never one-click.

Every push, at every scope, runs through the same outbox: serialized per row, idempotent, retrying with backoff, and surviving a restart mid-flight (§10.3).

---

## 7. Status, labels, comments, close gate

### 7.1 The six-stage pipeline

Jira DC refuses to set `status` directly; it must be driven through the workflow's transitions. Each workbook stores a **pipeline** — an ordered stage list that is also the board's column order:

```jsonc
{ "stages": [
    { "id": "to_start",        "label": "To start",        "status_ids": ["__TODO_STATUS_TO_START__"] },
    { "id": "in_progress",     "label": "In progress",     "status_ids": ["__TODO_STATUS_IN_PROGRESS__"] },
    { "id": "done",            "label": "Done",            "status_ids": ["__TODO_STATUS_DONE__"],
      "is_dev_done": true },      // ← triggers the close gate (§7.4) AND the spawn (§7.6)
    { "id": "testing_pending", "label": "Testing pending", "status_ids": ["__TODO_STATUS_TEST_PENDING__"],
      "owner_template": "testing" },
    { "id": "testing_done",    "label": "Testing done",    "status_ids": ["__TODO_STATUS_TEST_DONE__"],
      "owner_template": "testing" },
    { "id": "automation_done", "label": "Automation done", "status_ids": ["__TODO_STATUS_AUTOMATION_DONE__"],
      "owner_template": "automation", "is_terminal": true }
  ],
  "blocked":       { "mode": "flag", "flagged_field": "__TODO_CF_FLAGGED__" },
  "stage_mode":    "derived",     // "derived" | "status" — see below
  "enforce_order": false          // true = block skipping stages
}
```

#### `stage_mode` — the one decision that matters here

Your last three stages describe QA work, and QA work lives on the tickets §7.6 spawns. Two ways to model that:

| mode | How the last three columns get populated | Needs a Jira workflow change? |
|---|---|---|
| **`derived`** (default) | A dev TASK's own journey ends at **Done**. The spawned **Testing** ticket occupies `testing_pending` while open and `testing_done` when closed; the spawned **Automation** ticket occupies `automation_done` when closed. Stage is computed from `(spawn_template_id, status_category)`. | **No** — works on a stock To Do / In Progress / Done workflow |
| **`status`** | All six are real Jira statuses on one workflow, and a single ticket walks the whole way. | **Yes** — a Jira admin must add `Testing Pending` / `Testing Done` / `Automation Done` statuses and transitions |

`derived` is the default because it needs nothing from your Jira admin and it matches what your rules already imply: Done hands off to two new tickets, and those tickets' own lifecycles *are* the testing and automation stages. The `owner_template` key on a stage says which spawned template may occupy it. Switching to `status` later is a config change, not a code change — the board and grid read `row.stage` either way.

`__TODO_*__` placeholders resolve via §14. Setup pre-fills what it can from `GET /rest/api/2/project/{key}/statuses` (`statusCategory` `new`→`to_start`, `indeterminate`→`in_progress`, `done`→`done`) and leaves the rest clearly unset rather than guessing.

#### Blocked is a flag, not a stage

You listed six stages and Blocked is not among them, which is the right call — a ticket is blocked *while in* some stage, so making it a seventh column would lose that information. `row.blocked` is therefore an orthogonal boolean backed by Jira's **Flagged** field: a ⚑ badge on the row and a red left border on the board card, visible in whichever column the item actually sits in, plus a **Blocked only** board filter and a swimlane option. If you would rather have it as a real column, `blocked.mode: "stage"` adds it to `stages` instead.

**Changing stage from a cell or board:** open the Stage cell → the stage list. On pick:
1. **If the target stage is `done`, run the close gate (§7.4) first.** It fails → stop here, make no Jira call, and open the gate panel naming exactly what is missing.
2. `GET /rest/api/2/issue/{key}/transitions?expand=transitions.fields`
3. Find a transition whose `to.id` is in the target stage's `status_ids`. Several candidates → prefer an exact `status_ids[0]` match, else prompt.
4. No single-hop transition exists → compute a shortest path over the cached workflow graph and offer *Move via "In Review" → "Done" (2 steps)*; the user confirms before any multi-hop runs.
5. The transition requires fields (e.g. Resolution) → render a small dialog built from `transitions.fields` and post them in the same call:
   `POST .../transitions` → `{ "transition": {"id":"31"}, "fields": {"resolution":{"name":"Done"}} }`
6. Refetch the issue's status and write back `status_id` / `status_name` / `stage`.
7. **If the new stage is `done`, hand off to the spawn engine (§7.6).** The transition is already committed at this point; spawning is a separate queued step that reports its own success or failure.

If no path exists, the cell stays put and surfaces the reason plainly ("PROJ-12's workflow has no transition from Blocked to Done"). Nothing is faked locally — a stage shown in the grid is always derived from the status Jira reports.

`enforce_order: true` additionally rejects a stage jump that skips a stage (In progress → Testing done), with an override in the confirm dialog.

### 7.2 Labels

Label chips in the grid cell and on board cards. **The picker's options come from the admin-curated label catalog** (§8.8) — the team's agreed vocabulary, with colours and descriptions — rather than free text, which is what stops `ui-bug` / `ui_bug` / `uibug` accumulating. Jira's own suggestions (`GET /rest/api/2/jql/autocompletedata/suggestions?fieldName=labels&fieldValue=…`) and labels already seen in the workbook appear in a separate **not in catalog** group below the catalog entries, so strays stay visible and promotable but never look canonical. A `labels.allow_adhoc` setting (default **off**) controls whether a non-catalog label can be applied at all.

Writes use the delta form, not a whole-array replace, so concurrent label edits by others are not clobbered:
```jsonc
PUT /rest/api/2/issue/PROJ-456
{ "update": { "labels": [ {"add": "platform"}, {"remove": "wip"} ] } }
```
Jira rejects labels containing spaces; the input rejects them inline and offers the hyphenated form. Chips render optimistically with a pending tint until the 204 lands, then settle; on failure they revert and the row shows an error chip. A multi-row selection supports bulk add/remove labels in one batched outbox pass.

### 7.3 Comments

**Per-task.** The comment icon in a row (badge = count) opens a right-hand drawer: thread newest-first, author avatar, relative time, and a composer. Posting:
```jsonc
POST /rest/api/2/issue/PROJ-456/comment
{ "body": "Design doc reviewed, see [doc|https://…]" }
```
Body is **Jira wiki markup** — DC's native format, not Cloud's ADF. The composer is plain text with a small toolbar that inserts wiki markup (`*bold*`, `{{code}}`, `[text|url]`, bullet `*`), plus a live preview via `POST /rest/api/2/issue/{key}/comment?expand=renderedBody` round-trip or local renderer. `@` mention typeahead inserts `[~username]`. Comments post through the outbox, so an offline composer still delivers; a pending comment shows in the thread greyed with a retry affordance.

**Refresh latest, per task.** Button in the drawer → `GET …/comment?orderBy=-created&maxResults=50`, upsert by `jira_comment_id`, detect edits via `updated`.

**Refresh latest, epic-wide.** The sheet toolbar's *Fetch all comments* pulls every comment for every issue on the sheet in one pass:
```
POST /rest/api/2/search
{ "jql": "key = PROJ-123 OR \"Epic Link\" = PROJ-123 OR parent in (…feat keys…)",
  "fields": ["comment","updated","summary"],
  "startAt": 0, "maxResults": 50 }
```
Jira caps embedded comments per issue, so for any issue where `fields.comment.total > fields.comment.comments.length` the engine follows up with a per-issue paged fetch (concurrency 5). Progress shows as `47/120 issues`. Result: comment counts update across the grid, new comments get an unread dot, and an **Activity** panel lists everything new on the epic since last refresh, grouped by issue, newest first — this is the "what moved today" view. A workbook-level *Fetch all comments* does the same across every sheet. Optional auto-refresh on a 5/15/60-minute timer, off by default.

`comment_fts` backs a search box over all fetched comments in the workbook.

### 7.4 Close gate — no Done without links

**Close *is* the `done` bucket.** There is no separate Close concept in the app: whatever moves a row into `done` — the Status cell, the board drag, bulk actions, the detail drawer — passes through one gate.

The rule you want: a ticket cannot reach Done until it carries the evidence links, e.g. a Gerrit change or a design doc.

#### Configuration (per workbook, Workbook settings → Close gate)

```jsonc
{
  "enabled": true,
  "applies_to": ["feat", "task"],        // add "epic" to gate epics too
  "require_all": [
    { "id": "code", "label": "Gerrit change",
      "source": "links", "link_type": "gerrit", "min": 1,
      "url_pattern": "^https://gerrit\\.corp\\.example\\.com/c/\\d+",
      "levels": ["task"] }
  ],
  "require_any": [                        // satisfy at least one
    { "id": "design", "label": "Design doc",
      "source": "links", "link_type": "design", "min": 1 },
    { "id": "design_field", "label": "Design doc column",
      "source": "field", "field_key": "design_doc" }
  ],
  "also_require_fields": ["reviewer", "end_date"],   // non-link prerequisites
  "scan_comments": true,                  // count link URLs found in comment bodies
  "allow_override": true,
  "override_requires_reason": true,       // reason posted to Jira as a comment
  "override_roles": []                    // v1: single user, so advisory only
}
```

Rules are user-editable rows in a small table UI — add rule, pick source, pick link type, set a URL regex, choose which levels it applies to. Shipping default: **`require_any` of Gerrit-or-design-link on `task` and `feat`, override allowed with a reason.** Turning the gate off entirely is one toggle.

#### Where a "link" can come from

| `source` | Read from |
|---|---|
| `links` | the `Links` cell (typed multi-link, §5.1), filtered by `link_type` |
| `field` | any `url` / `text` column, e.g. a `Design doc` column |
| `remote_links` | Jira native: `GET /rest/api/2/issue/{key}/remotelink` |
| `issue_links` | `fields.issuelinks` — e.g. an "implemented by" link |
| `comments` | URL scan over fetched comment bodies when `scan_comments` is on — catches the very common case of a Gerrit bot pasting the change link into the ticket |
| `dev_status` | optional: the Gerrit/Jira integration panel, if that plugin is installed |

`url_pattern` is an anchored regex, so "a link" can be made to mean specifically *your* Gerrit host and not any random URL. Patterns are validated when the rule is saved, and a failing pattern disables the rule loudly instead of silently passing everything.

#### Enforcement

- **Client pre-warns.** When the Status menu opens, Done is rendered disabled with a tooltip listing the unmet rules, and a 🔒 badge shows on the row. Board columns for Done reject the drop with the same message and animate the card back.
- **Server enforces.** `POST /api/rows/:id/transition` re-evaluates the gate immediately before calling Jira — against freshly-read remote links, not a stale cache. The client check is only an affordance; the server is the authority, so a stale tab or a direct API call cannot bypass it.
- **Gate panel.** Failing the gate opens a checklist: ✓/✗ per rule with the reason, and an inline **Add link** row (type picker + URL + title) with live `url_pattern` validation. Adding a link there satisfies the rule in place and the Close button enables without leaving the panel.
- **Override.** If `allow_override`, a *Close anyway* button requires a typed reason (min 10 chars). The reason is posted to the issue as a Jira comment (`Closed without <rule>: <reason>`) and recorded in `sync_log`, so the bypass is visible in Jira rather than only locally. If `allow_override` is false, there is no bypass in the UI at all.
- **Bulk close** evaluates per row: passing rows transition, failing rows stay put and are listed in a summary panel with a *Fix these* link that opens the gate panel for each. A bulk close never partially closes silently.
- **Reopen** from `done` is ungated.

#### Writing links back to Jira

A link added anywhere in the app persists to the `Links` cell **and** pushes to Jira as a native remote link, so it appears in Jira's own Links panel for people who never open this app:

```jsonc
POST /rest/api/2/issue/PROJ-456/remotelink
{ "globalId": "gerrit=4821",                       // idempotent: re-push updates, never duplicates
  "relationship": "implemented by",
  "object": { "url": "https://gerrit.corp.example.com/c/4821",
              "title": "PROJ-456: add OIDC shim",
              "icon": { "url16x16": "…/gerrit.png", "title": "Gerrit" } } }
```

New outbox kind `remote_link` (upsert + delete) handles this, with the same retry/idempotency treatment as every other write (§10.3). Deleting a link in the sheet removes the remote link by `globalId`.

#### Gate status in the grid
A small 🔗/🔒 indicator in the Status cell shows gate readiness at a glance for any non-done row: green when all rules pass (ready to close), grey when not yet. A sheet-level filter **Ready to close** surfaces every row that passes the gate but is still open — the practical "what can we land today" list. The inverse filter, **Blocked from close**, lists rows whose only obstacle is a missing link.

### 7.5 Commit — the sheet plans, the board shows committed work

A `Commit` column (`commit` kind) with **three states**, because "we decided not to do this" and "nobody has looked at this yet" are different facts and collapsing them loses the one that matters:

| State | Cell | Meaning | On the Kanban? |
|---|---|---|---|
| **Blank** (`NULL`) | empty | undecided — not yet triaged. **The default for every new row.** | no |
| **Deferred** (`0`) | ○ | explicitly considered and not committed this cycle | no |
| **Committed** (`1`) | ✓ | signed up for | **yes** |

Blank is the default so a fresh sheet doesn't claim 200 deliberate decisions nobody made. **Clearing back to blank is a first-class action** — `Delete` / `Backspace` on the cell, *Clear* in its dropdown, or dragging a card back to the Undecided column on the Commit board (§8.3) — which is what lets you reset a triage pass and start it again, or undo a mis-click without leaving a false "we decided against this" behind.

Your rule — *whichever is committed, that alone comes to the Kanban board* — makes this the single gate between the two surfaces:

- **Sheet** = everything, in all three states. Backlog, ideas, half-specced FEATs, untriaged TASKs. This is where planning happens.
- **Kanban** = `committed = 1` only. Blank and deferred rows both stay off it. That filter is **default-on and cannot be removed** from the filter bar, only temporarily overridden by an explicit **Show not-committed** toggle (which reveals blank and deferred, each in its own muted style) — off by default, and it paints the board header amber while on so nobody mistakes it for the real board.

```jsonc
{ "mode": "label",                       // label | field | local
  "label_name": "committed",
  "jira_field_id": "__TODO_CF_COMMIT__", // only when mode = "field"
  "scope": "sprint",                     // sprint | release | quarter | none
  "board_requires_commit": true,         // your rule; false = commit is advisory only
  "auto_commit_on_sprint_assign": false,
  "lock_after_sprint_start": false,      // true = decommit needs a reason, logged
  "levels": ["feat","task","subtask"]
}
```

#### Where the flag is stored — pick one at setup

| mode | Stored as | Board filtering | Visible in Jira? | Represents all three states? |
|---|---|---|---|---|
| **`label`** (default) | a Jira label, default `committed` | **server-side in JQL** — fast, correct at any scale | Yes — the whole team sees it | **No** — see below |
| `field` | a Jira 3-option select customfield (`Committed` / `Deferred` / empty) | server-side in JQL | Yes | **Yes** |
| `local` | `row.committed` in SQLite only | client-side, after the JQL pull | No — invisible outside this app | Yes |

**A label can only say present or absent,** so in `label` mode Jira sees two states and the blank-vs-deferred distinction lives only in SQLite. That is fine for the Kanban (which only cares about committed) and fine for the Commit board (which reads local state), but it means someone looking at the issue in Jira cannot tell "deferred" from "untriaged". If that distinction needs to be visible in Jira, use `field` mode with a three-option select — it is the only mode that carries all three states across. The setup wizard states this rather than letting it be discovered later.

`label` is the default precisely because the board's data source is a JQL query (§8.4): a local-only flag would force the board to fetch everything and filter in the browser, which stops being viable past a few thousand issues. If you pick `local`, the spec still works — the board intersects JQL results with `row.committed` — but the tradeoff is stated plainly in setup rather than discovered later.

#### Behaviour
- **Setting any state** writes `commit_log` (`commit` / `defer` / `clear`), stamps or nulls `committed_at` / `commit_sprint_id`, and pushes through the outbox like any other write. Clearing to blank in `label` mode removes the `committed` label; in `field` mode it sends `null` to clear the select (§6.5).
- **Cycling** by clicking the chip goes blank → committed → deferred → blank, so the common case (commit it) is one click and the full cycle needs no menu. The dropdown offers all three plus **Clear** explicitly, for anyone who'd rather not count clicks.
- **Bulk** set-committed / set-deferred / **clear** from a multi-row selection, and a **Commit sprint** action that commits every row currently assigned to a sprint.
- **Rollups** report all three: a FEAT row shows `4 ✓ · 2 ○ · 7 —`, and the epic header adds committed-vs-delivered once the sprint closes. A single `4/7` would have hidden how much is still untriaged, which is usually the number you want at planning time.
- **Deferring or clearing an in-flight row** (anything past `to_start`) asks for a reason, logged to `commit_log` — this is the data that answers "what did we drop mid-sprint". Blanking in-flight work is specifically worth the prompt, since it erases the decision rather than recording a reversal.
- **Spawned tickets** inherit commit state from their template (§7.6), defaulting to committed so the testing and automation columns populate the moment a task hits Done.
- A sheet filter with all three states (**Committed** / **Deferred** / **Undecided**, multi-select) and a toolbar count that names each: `18 ✓ · 6 ○ · 17 —`.

### 7.6 Done → auto-create Testing + Automation tickets

When a row reaches the `done` stage, the app creates **two** follow-up tickets: one for testing, one for automation. This is the most side-effectful behaviour in the app, so it is specced around one property above all: **it must be impossible to create the same follow-up twice.**

#### Rules

```jsonc
{ "enabled": true,
  "trigger": { "stage": "done", "levels": ["task","subtask"] },
  "confirm_mode": "per_template",        // per_template | combined | first_time | never
  "spawn_on_remote_transition": false,   // see "Safety" below
  "allow_chaining": false,               // a spawned ticket never spawns again
  "templates": [
    { "id": "testing",
      "label": "Testing",
      "issuetype_id": "__TODO_ISSUETYPE_TESTING__",   // e.g. Task, or a QA type
      "placement": "sibling_task",       // sibling_task | subtask_of_source | child_of_feat
      "summary": "[Testing] {{source.summary}}",
      "description": "Test {{source.key}} — {{source.summary}}\n\nh3. Scope\n{{source.description}}\n\nh3. Links\n{{source.links}}\n\nh3. Exit criteria\n* Test cases written\n* Manual run recorded\n* Defects filed and linked",
      "fields": { "owner":    "{{source.reviewer | source.owner}}",
                  "co_owner": "{{source.owner}}",
                  "reviewer": "{{source.reviewer}}",
                  "priority": "{{source.priority}}",
                  "start_date": "{{today}}",
                  "end_date":   "{{today + 3d}}" },
      "labels":   ["testing", "spawned", "{{source.labels}}"],
      "inherit":  ["epic_link", "sprint", "components"],
      "copy_links": true,                // carry the Gerrit/design links across
      "link_type": { "name": "__TODO_LINKTYPE_TESTED_BY__", "direction": "outward" },
      "committed": true,
      "stage": "testing_pending"
    },
    { "id": "automation",
      "label": "Automation",
      "issuetype_id": "__TODO_ISSUETYPE_AUTOMATION__",
      "placement": "sibling_task",
      "summary": "[Automation] {{source.summary}}",
      "description": "Automate coverage for {{source.key}} — {{source.summary}}\n\nh3. Depends on\n{{source.key}} and its testing ticket\n\nh3. Exit criteria\n* Automated case merged\n* Running in CI",
      "fields": { "owner": "{{source.reviewer | source.owner}}", "priority": "{{source.priority}}",
                  "start_date": "{{today}}", "end_date": "{{today + 7d}}" },
      "labels":  ["automation", "spawned", "{{source.labels}}"],
      "inherit": ["epic_link", "sprint"],
      "link_type": { "name": "__TODO_LINKTYPE_RELATES__", "direction": "outward" },
      "committed": true,
      "stage": "to_start"
    }
  ]
}
```

Templates are editable in Workbook settings — a small form per template (issue type, placement, summary/description with a variable picker, field mapping, labels, link type, commit default). Add, remove, duplicate, or disable a template; two is the default, not a limit.

**Variables:** `{{source.key|summary|description|owner|co_owner|reviewer|priority|labels|links|epic_key|sprint|end_date}}`, `{{epic.key}}`, `{{sheet.name}}`, `{{me}}`, `{{today}}`, `{{today + Nd}}`. `a | b` falls back to `b` when `a` is empty. An unresolvable variable renders empty and is listed in the preview rather than emitting a literal `{{…}}` into Jira.

#### Flow

1. Transition to `done` succeeds (close gate already passed, §7.4).
2. **Idempotency check** — for each template, `SELECT` from `spawn_record` on `(source_issue_id, template_id)`. A row in `inflight`/`done` means skip. The `UNIQUE` constraint makes this safe even under a race: a second attempt fails the insert and is dropped, never retried into a duplicate.
3. **Duplicate check against Jira** — if the source already carries an outward issue link of the template's `link_type` to an open issue, record `skip_reason: 'already_exists'` and skip. This catches follow-ups someone created by hand in Jira.
4. **Prompt the user — one dialog per ticket.** `confirm_mode: "per_template"` (the default) shows a **separate prompt for Testing and then for Automation**, in template order, each one self-contained:

   ```
   ┌─ Create Testing ticket?  ────────────────── step 1 of 2 ──┐
   │  from  T-4  Build OIDC shim          ✔ Done               │
   │  type  Task        placement  sibling of T-4        [▾]   │
   │  ─────────────────────────────────────────────────────────│
   │  Summary      [Testing] Build OIDC shim                   │
   │  Owner        P. Nair  (from Reviewer)              [▾]   │
   │  Priority     ↑ High          Stage  ⧗ Testing pending    │
   │  Start → End  2026-02-04 → 2026-02-07               [📅]  │
   │  Labels       testing · spawned · platform                │
   │  Links        🔗 2 carried over from T-4                     │
   │  Description  ┌───────────────────────────────────────┐   │
   │               │ Test T-4 — Build OIDC shim            │   │
   │               │ h3. Exit criteria                     │   │
   │               │ * Test cases written …                │   │
   │               └───────────────────────────────────────┘   │
   │  ─────────────────────────────────────────────────────────│
   │  ☑ Commit (show on board)        ☐ Don't ask again        │
   │        [Skip Testing]  [Skip both]  [Create & next →]     │
   └───────────────────────────────────────────────────────────┘
   ```

   Then the Automation prompt, same shape, pre-filled from its own template and showing `step 2 of 2` plus the key just created (`linked to PROJ-501`). Keeping them separate is the point: the two tickets have genuinely different owners, dates, labels and exit criteria, and a combined dialog makes it easy to approve the automation ticket without reading it. **Skip** on either one records `skip_reason: 'user_declined'` and leaves `spawn_record` free, so you can create it later from the ⋮ menu.

   Other modes, for teams that want less friction: `combined` shows both drafts in one dialog; `first_time` prompts once per workbook with a *Don't ask again* box; `never` creates both silently. `per_template` is the default because these are real tickets in a shared tracker and two seconds of reading is cheap insurance.
5. Insert `spawn_record` rows as `inflight`, then enqueue two `create_issue` outbox entries with `idempotency_key = sha256(source_issue_id + template_id)`.
6. On success: write the Jira issue link (`POST /rest/api/2/issueLink`), copy remote links if `copy_links`, insert the rows into the sheet immediately under the source, set `spawned_from_row_id` / `spawn_template_id`, apply `committed`, and mark `spawn_record` `done`.
7. The source row shows a chip: **⤷ PROJ-501 testing · PROJ-502 automation**, click to jump.

#### Safety

These are real tickets in a real tracker, so:

- **A remote transition does not spawn.** If a pull-sync (§10.2) observes someone closing the ticket in the Jira UI, the default `spawn_on_remote_transition: false` means nothing is created; the row gets a **2 follow-ups suggested** chip with a one-click *Create them* action. Without this, one person bulk-closing twenty tickets in Jira would silently mint forty more. Turning it on is an explicit opt-in with a warning.
- **Spawned tickets never spawn.** `allow_chaining: false` means a row with `spawned_from_row_id` set is skipped at step 2 — otherwise a closed Testing ticket would spawn its own testing ticket, forever.
- **Partial failure is reported, not retried blindly.** If the testing ticket is created and the automation one 400s, the row shows `1 of 2 follow-ups failed` with Jira's own error text and a *Retry* that re-runs only the failed template. The transition is never rolled back — un-transitioning is not reliably possible, and pretending otherwise would be worse than reporting it.
- **Dry run.** A *Preview follow-ups* action on any row opens the same per-template prompts in read-only mode, rendering exactly what would be created without transitioning anything. Use it to tune templates before the first real Done.
- **Create later.** A row whose follow-ups were skipped shows a *2 follow-ups not created* chip; the ⋮ menu's **Create follow-ups** reopens the prompts individually, so declining is reversible.
- **Bulk Done** runs the gate and the spawn per row, then shows one summary: transitioned, gated, spawned, skipped, failed — with counts and a drill-down.
- **Undo.** Immediately after a spawn, an *Undo* toast offers to delete the two created issues (requires `DELETE_ISSUES` permission; falls back to closing them with a comment when the token lacks it) and clears the `spawn_record` so a later Done can spawn cleanly.

#### Placement options

| `placement` | Jira parentage | Appears in the sheet as |
|---|---|---|
| `sibling_task` (default) | same Epic Link + Sprint as the source | a TASK row directly under the source, marked ⤷ |
| `subtask_of_source` | `fields.parent` = the source TASK | a SUBTASK row nested under the source |
| `child_of_feat` | same Epic Link, under the source's FEAT | a TASK row at the end of that FEAT's children |

### 7.7 Colour coding

One palette, defined once, used everywhere a stage appears: the Stage cell, the row's left edge, board column headers, board cards, the detail drawer, KPI and label chips, and the XLSX / PDF exports. Stage colour is a property of the stage in `pipeline.stages[]`, so renaming or re-colouring a stage updates every surface at once.

#### Defaults

The four you specified are the defaults, with the remaining stages filled in so the pipeline reads left-to-right as a progression:

| Stage | Colour | Icon | Light bg / text / border | Dark bg / text |
|---|---|---|---|---|
| **Not started** (`to_start`) | **White** | ◯ | `#FFFFFF` / `#1F2328` / `#D0D7DE` | `#1C2128` / `#E6EDF3` |
| **In progress** (`in_progress`) | **Yellow** | ◐ | `#FFF8C5` / `#4D2D00` / `#D4A72C` | `#3B2300` / `#F2CC60` |
| **Done** (`done`) | **Green** | ✔ | `#DAFBE1` / `#0A3622` / `#2DA44E` | `#0F2A1A` / `#56D364` |
| Testing pending | Orange | ⧗ | `#FFF1E5` / `#5C2B00` / `#FB8F44` | `#3A1D00` / `#F0883E` |
| Testing done | Blue | ⧗✔ | `#DDF4FF` / `#0A3069` / `#54AEFF` | `#0C2D48` / `#79C0FF` |
| Automation done | Purple | ⚙✔ | `#FBEFFF` / `#3C1E70` / `#A475F9` | `#2A1A4A` / `#D2A8FF` |
| **Blocked** (flag, §7.1) | **Red** | ⚑ | `#FFEBE9` / `#6E0A0A` / `#CF222E` | `#3C1618` / `#FF7B72` |

Every colour is editable per workbook in the admin dashboard (§8.8) from a fixed token palette — not a freeform colour picker, because arbitrary hexes are how a palette stops being accessible.

#### Three details that make white, yellow, green, red actually work

**1 — White needs a border.** A white chip on a white grid is invisible, so `to_start` always renders with its `#D0D7DE` border; the border is part of the token, not decoration. In dark mode "white" becomes the neutral surface `#1C2128`, because a literal white chip in a dark sheet is a flashbang. The stage keeps its name and meaning — only the surface adapts.

**2 — Blocked is an overlay, not a colour slot.** Since blocked is a flag rather than a stage (§7.1), red cannot replace the stage colour or you would lose the stage. A blocked row keeps its stage chip and gains a red ⚑ badge plus a 3px red left border on the row and card. So "in progress but blocked" reads as yellow-with-red-flag, which is the truth; a solid red card would have thrown away the yellow.

**3 — Colour is never the only signal.** Each stage carries a distinct icon and its text label in the chip, so the grid stays readable for the ~8% of men and ~0.5% of women with colour-vision deficiency — and green/red in particular is the single worst pairing to rely on alone, which is exactly the pairing here. Every token pair meets WCAG AA (≥4.5:1 text-on-background) in both themes, verified by a unit test over the palette so a future colour tweak cannot silently break contrast. A **high-contrast** and a **pattern fill** option (diagonal hatch on blocked, dots on testing) are available in user preferences.

#### Where the palette shows up

- **Grid:** the Stage cell is a filled chip; a 3px left border tints the row, with a *Row tinting: off / stage / blocked only* preference since a fully tinted sheet is tiring to read.
- **Board:** column headers take the stage colour at full saturation; cards take a 4px top stripe rather than a full fill, so the card body stays legible.
- **Exports:** XLSX writes real cell fills from the same tokens with a colour key on the `_Summary` tab; PDF and PNG use the light palette; CSV/JSON carry `stage` and `stage_color` as data.
- **Rollups and charts:** epic header progress bars and the KPI × stage pivot reuse the stage colours, so a chart and the grid never disagree about what green means.

### 7.8 The scheduling engine

A deterministic forward pass over the dependency graph. It runs server-side so every client agrees, and its outputs (`computed_start`, `computed_end`, `total_slack`, `on_critical_path`) are persisted on the row.

#### Working calendar

Durations in `d` are working days, so the engine needs to know what a working day is. `calendar` holds working weekdays (Mon–Fri default) and `calendar_exception` holds holidays and working weekends, editable in the admin dashboard (§8.8) with import from an `.ics` or a pasted date list. A calendar can be set per workbook or per sheet; otherwise the global default applies. Jira has no calendar model to borrow, which is why this lives here.

#### Recompute

1. **Collect** the affected subgraph — the edited rows and everything transitively downstream, across sheets and workbooks.
2. **Cycle check** by topological sort. A cycle is refused with the loop named (`T-8 → T-4 → T-7 → T-8`); the rows involved get `schedule_error: 'cycle'` and a red badge, and **no dates are written** — a partially-applied schedule is worse than a rejected edit.
3. **Forward pass** in topological order. For each `auto` row:
   - `earliest_start = max over predecessors of (constraint per dep_type, shifted by lag)` — FS from the predecessor's end + 1 working day, SS from its start, FF back-computed from its end, SF from its start.
   - Apply `constraint_kind`: `asap` takes the earliest; `snet` clamps forward; `fnlt` and `fixed` pin and flag a conflict if predecessors push past them.
   - `end = add_working_days(start, duration)` inclusive, per the calendar.
   - A row with no predecessors and no constraint anchors to its own typed Start; if it has neither, `schedule_error: 'missing_anchor'` and it lands in the Gantt's Undated tray rather than being invented at today.
4. **`manual` rows are never moved.** They act as fixed anchors their successors schedule from, and are drawn pinned in the Gantt. This is the escape hatch for "this date is contractual".
5. **Parent rollup.** A FEAT's span is `min(child start) → max(child end)` unless it has explicit dates; duration follows. Same derived-vs-explicit distinction as §8.5.
6. **Backward pass** computes late dates, `total_slack`, and the critical path (`slack = 0`).
7. **Write** the results, bump `schedule_rev`, mirror into the Start/End cells (marking them dirty for push), and broadcast a `schedule.patch` over SSE so every open client updates at once.

Recompute is incremental — only the affected subgraph — and runs inside the backend's single write transaction, so two people editing dates concurrently can't interleave into an inconsistent schedule. A full-sheet recompute is available from the toolbar for after a bulk import.

#### Cross-sheet blast radius

Because the graph spans sheets, an edit can move work in epics you aren't looking at. Every date edit, bar drag, duration change, or predecessor addition that would shift rows outside the current sheet shows a confirmation first:

```
Shifting T-4 by +3d will also move:
  Unified Auth     4 rows   (T-7, T-8, F-2 …)
  Billing v2       7 rows   latest end 2026-04-02 → 2026-04-09   ⚠ past sprint end
  Mobile shell     1 row
                                   [Preview all 12]  [Cancel]  [Shift]
```

Rows outside your current sheet are never moved without this. A **dry-run** mode (`POST /api/schedule/preview`) returns the full diff for any proposed edit, which is also what the Gantt's drag preview uses.

#### Mirroring to Jira — and what doesn't survive

`row_dependency` is the source of truth; Jira issue links are an **optional, lossy mirror**, off by default per workbook.

| Concept | Jira can hold it? |
|---|---|
| "A must finish before B" | Yes — a `Blocks` link |
| Dependency type SS / FF / SF | **No** — mirrored as a plain `Blocks` link |
| Lag / lead (`+2d`, `-1d`) | **No** |
| Duration, slack, critical path, calendar | **No** |

So mirroring gives people in Jira the *existence* of a dependency, which is genuinely useful, while the scheduling semantics stay here. The setting says exactly this, and non-FS or lagged dependencies get `mirror_state: 'skipped'` with the reason visible rather than being flattened silently into something that means something else. Computed Start and End dates *do* push to their mapped Jira fields like any other value (§6.5), so the dates are visible to everyone; the arithmetic behind them is not.

---

## 8. Screens

### 8.1 Workbook switcher (home)

Grid of workbook cards: name, Jira project key + avatar, sheet count, open/done task counts, last sync time, sync health dot. Actions: **New workbook**, open, rename, duplicate (structure only or structure+rows), archive, export, delete. A left rail lists workbooks for one-click switching while working; `⌘K` opens a palette that jumps to any workbook, sheet, or issue key.

**New workbook wizard:** ① pick Jira project (searchable, from `/project`) → ② pick board (for sprints/columns) + default sprint → ③ confirm issue-type mapping for epic/feat/task with detected defaults → ④ review auto-detected special fields (§6.3) → ⑤ review the six-stage pipeline seed and `stage_mode` (§7.1) → ⑥ confirm seeded columns and their proposed Jira mappings. Every step is revisitable in Workbook settings; nothing is written to Jira during setup.

### 8.2 Sheet view (the spreadsheet)

```
┌──────────────────────┬──────────────────────────────────────────────────────────────────────┐
│ PROJ · Platform      │ PROJ-123  Unified Auth ✎        ⇧1  ⋮   [⇧ Push all 12] [⟳ Sync]    │
│ ──────────────────── │ ◐ In progress · Pri ↑High · KPI latency·uptime · Owner R.Kumar      │
│ EPICS            [+] │ 7 FEAT · 23 TASK · 18 committed · 2026-01-06 → 2026-03-31 · 🔗 doc  │
│ ▸ Unified Auth    ⇧12│                             👥 R.Kumar · A.Sharma · P.Nair          │
│   PROJ-123  ◐ 18/23  ├───┬─────┬──────────────────────┬───────────────┬─────┬──────┬───┬───┤
│ ▸ Billing v2         │   │ Key │ Summary              │ Stage       ▾ │ Cmt │ Pri ▾│ ⇧ │ ⋮ │
│   PROJ-204  ◯  2/14  ├───┼─────┼──────────────────────┼───────────────┼─────┼──────┼───┼───┤
│ ▸ Mobile shell       │ ▾ │F-1  │ ▸ SSO handshake      │ ◐ In progress │ ✓   │ ↑High│ 2 │ ⋮ │
│   PROJ-310  ✔ 11/11  │ ▾ │T-4  │  ↳ Build OIDC shim   │ ✔ Done        │ ✓   │ ↑High│ — │ ⋮ │
│ ▸ Observability      │   │S-11 │    ↳ Handle PKCE edge│ ◐ In progress │ ✓   │ ≡Med │ — │ ⋮ │
│   —  (not in Jira)   │   │T-7  │  ↳ ⤷[Testing] OIDC   │ ⧗ Testing pend│ ✓   │ ↑High│ — │ ⋮ │
│                      │   │T-8  │  ↳ ⤷[Automation] …   │ ◯ To start    │ ✓   │ ≡Med │ — │ ⋮ │
│ ── archived (2) ──   │   │T-5  │  ↳ Token refresh ⚑   │ ◐ In progress │ ✓   │ ≡Med │ 1 │ ⋮ │
│                      │   │T-6  │  ↳ Audit log hooks   │ ◐ 🔒In prog   │ ○   │ ≡Med │ — │ ⋮ │
│ ──────────────────── │ ▸ │ —   │ ▸ Session store      │ —             │ ○   │      │⟳Cr│ ⋮ │
│ ⊞ Board              │   │  +  │ + Add FEAT                                                │
│ ⚙ Workbook settings  ├───┴─────┴──────────────────────┴───────────────┴─────┴──────┴───┴───┤
│ 🛡 Admin dashboard   │  ⟵ KPI · Owner · Co-owner · Reviewer · Start · End · Links · Labels │
└──────────────────────┴──────────────────────────────────────────────────────────────────────┘
```

Reading the row states: **S-11** is a SUBTASK under T-4. **T-7 / T-8** are the Testing and Automation tickets §7.6 auto-created when T-4 hit Done, marked ⤷. **T-5** carries the ⚑ blocked flag while still sitting in In progress. **T-6** shows 🔒 — the close gate (§7.4) will not let it reach Done without a Gerrit or design link — and 🖊 next to P.Nair means they are editing that cell right now (§10.6). The **⇧** column counts unpushed changes per row; **⋮** opens the row action menu.

- **Epic header strip** holds the sheet's epic key, its epic-level field values (editable inline), rollups, and either *Create epic in Jira* or *Link existing epic* when unlinked.
- **Tree grid, three levels deep.** FEAT at depth 0 with a disclosure triangle, TASK at depth 1, SUBTASK at depth 2. Collapse state persists per level in `sheet.view_state`, with *Expand all / Collapse to FEATs / Collapse to TASKs*. `+ Add FEAT` at the bottom, `+ Add TASK` inside each expanded FEAT, `+ Add subtask` inside each expanded TASK.
- **Sheets-like behaviour:** arrow/tab navigation, `Enter` to edit, `Esc` to cancel, shift-click and shift-arrow range select, `⌘C`/`⌘V` against the system clipboard as TSV (paste into a range creates rows as needed), `⌘D` fill-down, `⌘Z`/`⌘⇧Z` undo-redo over a local operation log (undo of a pushed change enqueues the compensating Jira write and says so), column drag-reorder, drag-resize, right-click header for hide/freeze/sort, per-column filters, and a frozen left pane through Summary.
- **Row action dropdown (⋮).** Every row — epic header, FEAT, TASK, SUBTASK — carries the same menu, so each line is independently actionable without leaving the grid:

  | Item | Behaviour |
  |---|---|
  | **Create ticket in Jira** | composes the level-correct payload (§6.4) and creates it. Replaced by *Link existing issue…* / *Open in Jira ↗* once linked |
  | **Update summary** | inline editor, pushes scope `summary` |
  | **Update description** | full wiki-markup editor popover, pushes scope `description` |
  | **Update ETA** | date-range popover for Start → End, pushes both as one call |
  | **Update comments** | opens the comment drawer composer; posting pushes the comment |
  | **Update status** | submenu of the six pipeline stages (§7.1), gate-aware — Done is disabled with a reason when §7.4 is unmet |
  | ─ | |
  | **⇧ Push pending changes (n)** | scope `all` for this row |
  | **Preview payload** | the exact JSON that would be sent |
  | **Commit / Decommit** | §7.5 |
  | **+ Add subtask** | new SUBTASK child (hidden if the project has no sub-task type) |
  | **Preview follow-ups** | dry-run the Done spawn (§7.6) without transitioning |
  | **Duplicate row · Move to… · Delete row** | local structure; deleting a linked row offers *keep the Jira issue* or *also delete in Jira* |

  Each **Update …** item shows a • dot when that specific field has unpushed changes, so the menu doubles as a per-field dirty report. Items the token lacks permission for (`CREATE_ISSUES`, `TRANSITION_ISSUES`, `ADD_COMMENTS`) are disabled with the missing permission named, checked once at connection time (§6.1) rather than discovered as a 403 mid-click.

- **Inline dropdowns.** Status and Commit are dropdown cells on every line — click the cell, pick, done — rather than only being reachable through the menu. Same for Priority, Owner, Co-owner, Reviewer, and Sprint.

- **Row state affordances:** unlinked rows show a dashed key cell and a *Create in Jira* button; dirty rows show **⇧ n**; `queued`/`syncing` show a spinner; `conflict` shows an amber chip opening the merge view; `error` shows red with the Jira message and *Retry*; rows with spawned follow-ups show the **⤷** chip (§7.6).
- **Multi-select actions bar** appears on selection: create in Jira, set stage, commit/decommit, add/remove labels, set KPI, set owner, set sprint, move to another FEAT or sheet, export selection.
- **Vertical sheet rail** down the left side, one entry per EPIC — not a horizontal tab strip. Epic summaries are sentences, not words, and a vertical rail shows them in full where a bottom strip truncates everything to "Unified A…". Each entry shows the epic key, its stage chip, a `done/total` task count, and a **⇧** badge when the sheet has unpushed changes, so you can see which epics need attention without opening them.

  - Drag to reorder; double-click to rename (renaming offers to push `summary` to the epic); right-click for duplicate / colour / archive / delete.
  - **`+`** → **New sheet**, offering *Create new epic in Jira* or *Import existing epic* (enter `PROJ-123` and the whole FEAT → TASK → SUBTASK tree pulls into rows in one go).
  - Collapsible to a 48px icon strip (`⌘\`) when you want the full width for columns, and resizable by dragging its edge. Width persists per user.
  - Archived sheets sit in a collapsed group at the bottom. A filter box appears above the list once there are more than ~12 epics, and `⌘K` jumps to any sheet, workbook, or issue key from anywhere.
  - The rail's footer holds the view switches — **◫ Commit board** (§8.3), **⊞ Kanban** (§8.4), **▭ Gantt** (§8.5), **⚙ Workbook settings**, and **🛡 Admin dashboard** (§8.8, admin passphrase required) — so navigation lives in one column instead of being split between a top bar and a bottom strip.

### 8.3 Commit board

The staging surface between the sheet and the Kanban. The sheet holds everything; the Kanban shows only committed work (§7.5); **this is where you decide which is which.**

```
┌─────────────────────────────────────────────────────────────────────────────────────┐
│ ◫ Commit board · PROJ         Sprint 23 ▾        [⟳ Jira] [⇧ Push 4] [⬇ Export]    │
├─────────────────────────────────────────────────────────────────────────────────────┤
│ Labels ▾ ⬤platform ⬤q1-goal ✕   Owner ▾ all  KPI ▾ all  Epic ▾ all   [⌕ search]   │
│                                            ⟨AND⟩ · 41 shown · clear all             │
├───────────────────────────┬───────────────────────────┬─────────────────────────────┤
│  — UNDECIDED        17    │  ○ DEFERRED          6    │  ✓ COMMITTED        18     │
│  ───────────────────────  │  ───────────────────────  │  ─────────────────────────  │
│  ▸ Unified Auth           │  ▸ Unified Auth           │  ▸ Unified Auth      12    │
│  ┌──────────────────────┐ │  ┌──────────────────────┐ │  ┌────────────────────────┐ │
│  │ T-9 Session store ◯  │ │  │ T-12 Legacy shim  ◯  │ │  │ T-4 Build OIDC  ✔ Done │ │
│  │ unassigned ⬤platform │ │  │ P.Nair · next cycle  │ │  │ A.Sharma ↑High ⬤plat   │ │
│  └──────────────────────┘ │  └──────────────────────┘ │  └────────────────────────┘ │
│  ┌──────────────────────┐ │           …               │  ┌────────────────────────┐ │
│  │ T-6 Audit hooks ◐ 🔒 │ │                           │  │ T-5 Token rfsh ◐ ⚑     │ │
│  │ P.Nair ≡Med ⬤platform│ │                           │  │ R.Kumar ≡Med           │ │
│  └──────────────────────┘ │                           │  └────────────────────────┘ │
│  ▸ Billing v2             │  ▸ Billing v2             │  ▸ Billing v2         6    │
│           …               │           …               │           …                │
├───────────────────────────┴───────────────────────────┴─────────────────────────────┤
│ ☑ 3 selected  [✓ Commit]  [○ Defer]  [— Clear]  [Sprint ▾] [Owner ▾] [Labels ▾]    │
│ Committing 3 · Sprint 23 would hold 21 · R.Kumar 9 · A.Sharma 7 · P.Nair 5          │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

- **Three columns, drag freely between any of them** — **Undecided** (blank), **Deferred**, **Committed** — matching the tri-state field in §7.5. Dragging into Committed commits; into Deferred records a deliberate no; back into Undecided **clears to blank**, which is how you reset a triage pass without leaving false decisions behind. All three group by epic (switchable to owner, KPI, or label), scroll independently, and show counts in their header.
- **Why three and not two.** A two-pane board would force every untriaged item to look deliberately rejected. The Undecided column is the work queue for a planning session: you start with 17 there and the session is done when it's empty, which is a far better signal than a committed count that can't tell you how much you haven't looked at. A **Hide Undecided** toggle collapses it to a narrow strip once triage is finished and you just want the commit/defer split.
- **Filter by label — the primary filter.** The label picker draws its options from the **admin-curated label catalog** (§8.8), so you pick from the team's agreed vocabulary with its colours and descriptions rather than typing free text and inventing a near-duplicate. Multi-select with an AND / OR toggle, and a *labels not in catalog* group at the bottom of the picker surfaces strays that exist on Jira issues but not in the catalog — one click promotes a stray into the catalog or renames it to the canonical one. Alongside labels: owner, KPI, priority, stage, epic, sprint, and text search.
- **Bulk is the point.** Select with click, shift-click, or **Select all filtered**, then one **✓ Commit**, **○ Defer**, or **— Clear**. This is the "filter to `⬤q1-goal`, commit all 14" flow in two actions — and equally the "clear last quarter's decisions and re-triage" flow, which is why Clear is a first-class bulk action and not buried.
- **The capacity strip** under the panes keeps the decision honest: how many items the target sprint would hold after this change, broken down by owner and by KPI, with a warning when one person's share jumps sharply. It answers "are we signing up for a sane amount" at the moment of commitment rather than in retrospect.
- **Guard rails.** Deferring *or clearing* a row past `to_start` warns and asks for a reason (logged to `commit_log`, §7.5) — clearing especially, since it erases the decision rather than recording a reversal. Committing a row with no owner, or no KPI when `require_on_commit` is on (§5.6), is blocked with the reason named on the card. Rows failing those checks carry an amber outline *before* you try, so blockers are visible while you're still choosing.
- **Sprint targeting.** The sprint selector at the top sets what "committed" means for this session; committing can optionally assign the Jira sprint in the same action.
- **Push.** With `push_mode: manual` (§6.5), commits queue as dirty and the toolbar shows **⇧ Push n** — so you can stage a whole commitment, review it, and send it in one batch.
- **⟳ Jira** refreshes the underlying data the same way the Kanban's refresh does (§8.4).
- **Export** the two panes as XLSX/CSV — the sprint-commitment record people ask for at planning.

### 8.4 Kanban board view

Reached from the rail's **⊞ Kanban**. This board shows **committed items only** (§7.5) — it is the execution view, and the Commit board (§8.3) is what decides its contents. Blank and deferred items do not appear here, by design: the Kanban answers "what are we delivering and where is it", and untriaged work would drown that signal.

- **Columns** from `group_by`: the six pipeline stages (default, §7.1), the real board columns from `GET /rest/agile/1.0/board/{id}/configuration`, or assignee. Column headers show counts and optional WIP limits (amber when exceeded).
- **Swimlanes** optional by epic, owner, or FEAT.
- **Filter bar:** label multi-select (your primary requirement — pills, AND/OR toggle), owner multi-select (resolves against `Owner` if mapped, else `assignee`), sprint, issue level, sheet/epic, priority, **Ready to close / Blocked from close** (§7.4), text search, plus an **extra JQL** escape hatch appended with `AND`. Filter sets save to `board_view` and get shareable deep-link URLs.
- **Cards:** key, summary, assignee avatar, labels, story points, sprint, ⚑ blocked flag, comment count, 🔗 link count, 🔒 gate state, ⤷ spawned-follow-up chip, parent FEAT breadcrumb. Click opens the same detail drawer as the grid.
- **Card actions.** Each card carries the same **⋮ dropdown** as a grid row — update summary, description, ETA, comments, status, commit, push — plus a **⇧** push affordance when dirty. The board toolbar has **⇧ Push visible** (§6.6), scoped to the active filter and restated in its confirm dialog.
- **Drag-and-drop** across columns runs the §7.1 transition path (with its confirm dialogs); drag within a column calls `PUT /rest/agile/1.0/issue/rank`. Cards animate back on rejection with the reason.
- **⟳ Refresh from Jira.** A pull button in the board toolbar re-runs the board's JQL and updates every visible card from Jira — stage, assignee, labels, sprint, flags, rank, comment counts — so the board reflects work people did in Jira directly, outside this app. It shows last-refreshed age next to it (`updated 4m ago`), goes amber past the staleness threshold, and reports what changed afterward (`6 cards updated · 2 moved column · 1 new`), with moved cards briefly outlined so the change is visible rather than silent. Options: **auto-refresh** on a 1/5/15-minute timer (off by default, remembered per user), refresh on tab focus if stale, and a full **rebuild** that re-queries from scratch rather than incrementally. Local unpushed changes are never overwritten by a refresh — a card with pending edits keeps them and shows both values, routing to the §10.4 merge panel if they genuinely conflict.
- **Data source:** JQL against Jira, cached into the same `row` tables, so board and sheet never disagree. A refresh here also updates the sheet, and vice versa.
  ```sql
  project = PROJ
    AND issuetype in (Feature, Task)
      AND labels = "committed"                      -- §7.5: committed work only
    AND labels in ("platform","q1-goal")
    AND (assignee in (rkumar, asharma) OR "Owner" in (rkumar, asharma))
    AND sprint in (412)
  ORDER BY Rank ASC
  ```
  Label/owner values are bound as quoted literals through a JQL builder that escapes `"` and `\`; raw user text is never concatenated into JQL.

### 8.5 Gantt charts — per epic, and custom global views

A timeline view of one epic's whole tree, reached from the rail's **▭ Gantt** or from any sheet's toolbar. Per-epic by default — which is the right scope, since an epic is the unit people actually plan and review — with a **roll up to workbook** toggle that stacks every epic as a single summary bar for a portfolio view.

```
┌──────────────────────────────────────────┬──────────────────────────────────────────────┐
│ ▭ Gantt · Unified Auth    [views ▾]      │ Day Week [Month] Qtr  [⟳][⇧ 2][⬇]           │
│ colour by: ●FEAT ○stage ○owner           │ ☑ Deps ☑ Critical ☑ Baseline ☑ Slack        │
├──┬──────────────────────┬─────┬────┬─────┼──────────────────────────────────────────────┤
│ #│ Summary              │ Pred│ Dur│ End │   Jan         Feb      │ Mar        Apr      │
├──┼──────────────────────┼─────┼────┼─────┼─────────────────────────┼─────────────────────┤
│ 1│▾ F-1 SSO handshake   │     │ 38d│03-13│ ▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭  (derived)              │
│ 2│   T-4 Build OIDC shim│     │ 12d│01-21│ ███████████✔    ← FEAT 1 hue               │
│ 3│    S-11 Handle PKCE  │ 2SS │  8d│01-17│  ▓▓▓▓▓▓▓▓                                   │
│ 4│   T-7 ⤷[Testing]     │2FS+2│  6d│01-29│          ╶╶▶▓▓▓▓▓▓                          │
│ 5│   T-8 ⤷[Automation]  │ 4FS │ 10d│02-12│                ╶╶▶░░░░░░░░░░               │
│ 6│   T-5 Token refresh ⚑│ 2FF │ 11d│01-21│       ▨▨▨▨▨▨▨▨▨▨▨ ⚑                        │
│ 7│   T-6 Audit log hooks│ 6   │  9d│02-03│                 ▓▓▓▓▓▓▓▓▓🔒 ───slack        │
│ 8│▾ F-2 Session store   │     │ 24d│04-02│                        ▭▭▭▭▭▭▭▭▭▭▭▭ (derived)│
│ 9│   T-20 Store adapter │BV!14│ 14d│03-20│                 ╶╶╶╶╶╶▶█████████  ← FEAT 2  │
│10│   T-21 Migration     │ 9FS │ 10d│04-02│                           ╶╶▶▓▓▓▓▓▓▓        │
│  │                      │     │    │     │                  ┆baseline ─────            │
├──┴──────────────────────┴─────┴────┴─────┴──────────────────────────────────────────────┤
│ ⚠ 3 undated [Show]   Critical: 2→4→5, 41d   ⓵ row 9 depends on Billing v2 row 14 ↗     │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

Row 9's predecessor `BV!14` lives in another epic's sheet — the arrow enters from off-view with a jump link, and shifting Billing v2 row 14 will reschedule rows 9 and 10 here after the §7.8 blast-radius confirmation. Rows 2–7 share FEAT 1's hue; rows 9–10 share FEAT 2's.

#### Structure

The left pane **is the §8.2 tree grid** — same rows, same collapse state, same virtualization, a configurable subset of columns, defaulting to the scheduling set: **`#` · Summary · Predecessors · Duration · Start · End · Owner**. Editing any of them there recomputes and redraws immediately (§7.8). Only the right pane is new, which keeps the Gantt from becoming a second data path: there is one row model, and the timeline is a second renderer over it.

- **Bars** come from the `Start date` → `End date` pair, computed by the §7.8 engine for auto-scheduled rows.
- **Bar fill is the FEAT colour** — one distinct colour per FEAT, which is the default `color_by`. Every TASK and SUBTASK inherits its FEAT's colour, so a long timeline reads as coloured families and you can follow one feature across the chart without tracing indentation. Colours are auto-assigned from a 16-hue qualitative palette (max-distance ordering, so the first few FEATs are maximally distinguishable), persisted in `row.bar_color`, stable across reorder and reload, and individually overridable from the row's ⋮ menu or the FEAT's swatch in the left pane. Past 16 FEATs the palette repeats with a pattern variation rather than reusing a flat hue.
- **Stage still reads, without stealing the fill.** Since colour now encodes FEAT, stage is carried by the bar's treatment instead: hollow outline = not started, solid = in progress, solid with a ✔ cap = done, red hatch + ⚑ = blocked, ghosted = not committed (§7.5). So you get FEAT identity and stage at once, and neither needs a legend lookup. **`color_by` is switchable** to `stage` (the §7.7 palette, when stage is what you're reviewing), `owner`, or `kpi` — the toggle sits in the toolbar and the legend updates with it.
- **Accessibility.** A qualitative 16-hue palette cannot be distinguished by hue alone, so bars also carry their FEAT's short label at the left edge, the legend is always available, and a **pattern fills** mode gives each FEAT a distinct hatch in addition to its hue. Colour is never the only channel here either.
- **Derived bars.** A FEAT or epic with no dates of its own gets a hollow summary bar spanning `min(child start) → max(child end)`, labelled *derived*. Editing a derived bar prompts: *set explicit dates on F-1*, or *shift all children*. A parent that silently invents dates it doesn't have would be a lie in the one view people screenshot for status meetings.
- **Undated rows** are not hidden and not placed at an invented "today". They collect in an **Undated (3)** tray at the bottom with a one-click *Set dates* that drops the bar where you click on the timeline. Quietly omitting them is how a Gantt comes to look complete when a third of the work is unscheduled.
- **Zoom** day / week / month / quarter, with the window and scroll persisted per user in `sheet.view_state`. Today line, weekend and non-working-day shading, optional **sprint bands** from `jira_sprint_cache`, and milestone diamonds for zero-duration rows.
- **Group and colour by** FEAT (default), owner, KPI, or stage; swimlane mode draws a lane per group so an owner's whole load reads in one row.

#### Dependencies

Arrows render `row_dependency` (§5.7) — the same data the Predecessors column edits, so the grid and the chart are two views of one graph. Dependency type and lag are drawn distinctly: FS arrows land on the bar's left edge, SS on its start from below, FF on its end, and a lag is drawn as a labelled gap (`+2d`).

- **Draw a dependency** by dragging from one bar's edge to another's. The drop target determines the type (right→left = FS, left→left = SS, right→right = FF), and the resulting chip appears in the successor's Predecessors cell.
- **Cross-FEAT and cross-sheet arrows** are drawn in full inside a view that contains both endpoints. When a predecessor sits outside the current view, the bar shows an inbound stub with the target's key and a click-to-jump — rather than an arrow to nowhere, or worse, nothing at all.
- **Cycle detection runs before anything is written** (§7.8), with the loop named. No dates are applied on a cycle.
- **Delete** a dependency by selecting its arrow or removing the chip from the Predecessors cell — same effect either way.
- **Edits recompute, they don't just warn.** Adding a dependency reschedules downstream auto rows immediately and shows the §7.8 blast-radius confirmation if the shift crosses into other sheets. A `manual` successor that now conflicts with its predecessor is flagged red instead of being moved, since manual means pinned — and **Resolve** offers to shift it, or to switch it back to auto.
- **Critical path** toggle outlines the zero-slack chain from the §7.8 backward pass, with the total in the footer. A **Slack** display option draws each bar's float as a thin trailing extension, which is what tells you where a slip is absorbable.

#### Editing

Drag a bar to move it, drag either edge to resize, or edit the dates in the grid — all three paths write the same `Start date` / `End date` cells and are therefore identical to any other edit (§6.5): they mark dirty, show **⇧**, and wait for a push. Dragging a bar in a shared sheet respects the §10.6 advisory lock and shows another person's drag live over SSE.

- Snapping to day / week / sprint boundaries, toggleable, with `Alt` for free positioning.
- Multi-select bars and drag them together, preserving relative offsets — the "slip the whole feature by a week" operation.
- Keyboard: arrows nudge by one unit, `Shift+arrows` resize, so the view is fully operable without a mouse.
- **Dependency cascade is opt-in per drag.** Holding `Shift` while dropping offers to shift dependents by the same delta, previewed before it applies.

#### Baselines and slip

**Take baseline** snapshots every row's current dates into `gantt_baseline` — typically at sprint or quarter start. With **Baseline** on, each bar shows a thin grey reference bar beneath it, so slip is visible as the offset between the two rather than something you reconstruct from memory. The footer reports aggregate slip (`+6d median, +18d worst: T-5`), and a **Slip** column can be added to the grid. Baselines are named, listable, and comparable against each other; they are local snapshots and never pushed to Jira.

#### Refresh and export

**⟳ Jira** re-pulls dates, stages, and links for the epic (same engine as §8.4) and reports what moved, with changed bars briefly outlined. Local unpushed drags are never overwritten.

**⬇ Export** — **PNG** and **PDF** of the chart as laid out (paginated by date range in PDF, with the grid columns repeated on each page — the format that actually goes into a status deck), **SVG** for vector editing, **XLSX** with one row per item and a date-matrix block whose cells are filled in the stage colours, and **JSON** carrying bars, dependencies, baseline, and critical path for anything downstream. Scope: this epic, selected rows, or all epics rolled up.

#### Custom Gantt views, including global ones

Beyond the per-epic chart, a **Gantt view** is a saved, named object (`gantt_view`) that pulls work by selection rather than by epic — which is how you get one chart spanning the whole programme.

**New Gantt view** → pick:

| | |
|---|---|
| **Scope** | this sheet · this workbook (all epics) · **global** (several workbooks) |
| **Pull** | **FEAT activities** (default — one bar per FEAT, children rolled up: the programme-level view), or FEAT + TASK, or everything to SUBTASK |
| **Filter** | epics, specific FEATs, labels (from the §8.8 catalog), owners, KPIs, priority, sprint, commit state, stage, plus an extra-JQL escape hatch |
| **Group by** | FEAT · epic · owner · KPI · none — each becomes a swimlane |
| **Colour by** | FEAT (default) · epic · stage · owner · KPI |
| **Show** | dependencies · critical path · baseline · sprint bands · undated tray · slack |

So "a global Gantt of FEAT activities pulled from every epic, grouped by epic, coloured per FEAT, dependencies on" is one saved view — and the obvious one to build first. Because the §7.8 graph already spans sheets, **cross-epic dependency arrows draw correctly here**, which is the whole reason this view earns its place: it is the only surface where a dependency between two epics is actually visible as a line rather than inferred.

- Views are listed in the rail under Gantt, reorderable, with a **⭐ default** that opens on click.
- **Personal or shared** — `owner_user_id` NULL means shared with the workbook; shared views get a copy-link URL that reproduces scope, filters, zoom, and date window.
- Each view can pin its own **baseline**, so a quarterly programme view compares against the quarter's commitment while an epic view compares against the sprint's.
- **Rollup bars** in FEAT-activity mode are derived spans (hollow, labelled *derived*, §8.5) with a child-count and `done/total` badge; expanding one in place reveals its tasks without leaving the view.
- Live: a schedule change anywhere arrives over SSE as a `schedule.patch`, so a global view left open on a wall display stays current.
- **Export** carries the view definition in its JSON and XLSX header, so the chart is self-describing — which filter produced it is part of the artifact, not something to remember.

#### Build note

The timeline is a custom windowed SVG renderer sharing the grid's virtualization — only visible rows and the visible date window are drawn — rather than a general-purpose charting library. Gantt libraries bring their own row model, which is exactly the thing that must stay shared with §8.2; bars, arrows, and a time axis are a few hundred lines, and the dependency graph and critical path are plain graph code.

### 8.6 Issue detail drawer

Right-side drawer, from grid or board: summary, description (wiki markup editor), all mapped + local fields, labels, status with available transitions, sprint, parent breadcrumb, comments thread, Jira changelog (`expand=changelog`), sync state with last push/pull, and *Open in Jira ↗*.

### 8.7 Settings (per user / per workbook)

My profile (display name, Jira username mapping, presence colour) · Workbook settings (project, board, hierarchy map, pipeline, close gate, commit config, spawn rules, special fields, re-detect) · Field library (§5.3) · View preferences (row tinting, high contrast, pattern fills, pause live updates, auto-refresh intervals) · Sync (intervals, concurrency, push mode, conflict default, sync identity) · Data (DB path, size, backup now, restore, export all, vacuum) · Logs (`sync_log` + `audit_log` viewers, request/response, token-redacted).

### 8.8 Admin dashboard

Reached from the rail's **🛡 Admin dashboard**, gated by the admin passphrase (§6.1) because this is where the Jira token and the team's shared vocabulary live. Left nav, eight panels.

```
┌─────────────────────┬────────────────────────────────────────────────────────────────┐
│ 🛡 ADMIN            │  KPIs                                        [+ Add KPI]      │
│ ─────────────────── │  ────────────────────────────────────────────────────────────  │
│ ▸ Jira connection ✓ │  ⠿  ⬤ P99 latency < 200ms      latency      used by 34   ⋮   │
│ ▸ KPIs           5  │  ⠿  ⬤ 99.95% uptime            uptime       used by 21   ⋮   │
│ ▸ Labels        12  │  ⠿  ⬤ Onboarding < 5 min       onboarding   used by  8   ⋮   │
│ ▸ Stage colours     │  ⠿  ⬤ Infra cost −15%          cost         used by  4   ⋮   │
│ ▸ People         9  │  ⠿  ⬤ Tech debt paydown        techdebt     used by 17   ⋮   │
│ ▸ Calendar      14  │  ── archived (2) ─────────────────────────────────────────────  │
│ ▸ Instance config   │     ◌ Mobile parity             mobile       used by  3  ↺    │
│ ▸ Health & audit    │                                                                │
└─────────────────────┴────────────────────────────────────────────────────────────────┘
```

#### 1 — Jira connection
The PAT panel (§6.1): base URL, the token's resolved Jira display name, fingerprint, expiry with a countdown, last verified, and **Update token** (validates the new token *before* replacing the old, so a bad paste can't take the app down). **Test connection** reports reachability, Jira version, and effective permissions per project. The token is never displayed or returned by any route. Rotation history from `credential_rotation` is listed below — actor, fingerprints, timestamp — with the token itself absent by construction.

#### 2 — KPIs (add / edit / delete)
A reorderable list backed by `kpi_option`. **Add KPI** takes a label, an auto-derived slug `key`, an optional description, and a colour from the §7.7 token palette. Rows are drag-reorderable (this order is the order everywhere the KPI picker appears), and each shows a live **used by N items** count so you know what you're touching before you touch it.

- **Edit** changes label, description, colour, or position freely. The `key` is immutable once created, which is what makes renaming safe: existing cell values reference the key, so "Onboarding < 5 min" can become "Onboarding < 3 min" without rewriting a single row.
- **Delete** is where the care goes. An unused KPI deletes outright. A KPI in use **cannot be hard-deleted** — the dialog offers three real choices: **Archive** (hides it from pickers, keeps it on the 17 items that have it, reversible), **Reassign then delete** (pick a replacement KPI; the 17 items are bulk-updated and the original is removed), or **Delete and clear** (strip it from all 17 items — stated with the exact count and marked irreversible). There is no silent cascade, because a KPI vanishing from two dozen tickets with no trace is the kind of data loss nobody notices for a month.
- **Scope** toggle per KPI: global (every workbook) or scoped to one workbook.
- **Import / export** the catalog as JSON or a pasted list, for bootstrapping from an existing OKR doc.
- Changes propagate live over SSE, so a picker open on someone else's screen updates rather than offering a KPI that no longer exists.

#### 3 — Labels (add / delete)
Same shape, backed by `label_catalog`, and this catalog is what **every** label picker in the app reads from — the sheet's Labels cell, the Commit board filter (§8.3), the Kanban filter (§8.4), and the spawn templates (§7.6).

**One thing to be clear about:** Jira has no label registry. Labels are free text on issues, so this catalog is *your* curated vocabulary, not a mirror of Jira. That has two consequences, both handled explicitly rather than left to surprise you:

- **Deleting from the catalog does not remove the label from Jira issues.** The delete dialog says so, shows the live usage count, and offers **Remove from catalog only** (default — the label stays on its N issues, just stops being offered in pickers) or **Also remove from N Jira issues** (a real bulk write, previewed as a list, confirmed by count, run through the outbox, undoable).
- **Strays get surfaced, not hidden.** **⟳ Sync usage from Jira** runs a JQL scan to refresh `usage_count` and lists labels present on issues but absent from the catalog, with one-click **Add to catalog** or **Merge into…** (which bulk-replaces the stray with the canonical label across its issues). This is how label sprawl gets cleaned up instead of accumulating.

Each label carries a colour, an optional description shown in picker tooltips, and an optional category for grouping. Validation enforces Jira's rules at entry — **no spaces** (the field offers the hyphenated form), length limits, and duplicate detection including near-duplicates (`ui-bug` vs `ui_bug`) with a *did you mean* prompt. **System labels** (`committed`, `testing`, `automation`, `spawned`) are marked and cannot be deleted, since §7.5 and §7.6 depend on them; they can be renamed, and renaming rewrites the configs that reference them in the same transaction.

#### 4 — Stage colours
The §7.7 palette, editable per workbook: each of the six stages plus the Blocked flag, picked from the fixed token set with a live preview of a grid row, a board card, and a chip in both light and dark. A contrast check runs on save and **refuses a pair below WCAG AA** rather than warning — the point of a fixed palette is that it cannot be made unreadable. Also here: pipeline stage labels and their status-id mappings (§7.1), and the `stage_mode` switch.

#### 5 — People
The identification list (§6.1): add a person with display name and **Jira username mapping**, deactivate, reorder, set presence colour. **Bulk match** resolves names against `GET /rest/api/2/user/search` and flags unmapped people, since an unmapped person can't be picked as an owner. Shows last-seen. Roles are editable here and stored now, enforced when M12 lands.

#### 6 — Instance config
A UI for everything in `jira.instance.ts` (§14): issue types, special fields, status ids, link types, Gerrit base URL, design-doc hosts. Each row shows current value, source (file / database / auto-detected), and a **Detect** button. A **Run doctor** action produces the §14 report inline, with per-row *Apply* for anything auto-detectable — so the placeholders can be resolved entirely by clicking, without editing a file. Values set here override the file.

#### 7 — Calendar & holidays
The working calendar the §7.8 engine schedules against. **Weekends are non-working by default** — `working_days: [1,2,3,4,5]`, Monday to Friday — so a `5d` task starting Friday ends the following Thursday rather than swallowing the weekend. The working-week checkboxes are editable for teams on a different week (e.g. Sun–Thu), and a sheet or workbook can override the global calendar.

**Holidays** are a dated list, added three ways:

| | |
|---|---|
| **Add holiday** | date (or a date range for a shutdown week) + label, e.g. `2026-03-25 Holi` |
| **Import** | paste a list of dates, upload a CSV, or import an `.ics` — the usual way a company holiday calendar already exists |
| **Working weekend** | the inverse: mark a Saturday as working for a release weekend (`calendar_exception.working = 1`) |

```
Calendar & holidays                    Working week: ☑M ☑T ☑W ☑T ☑F ☐S ☐S
───────────────────────────────────────────────────────── [+ Add]  [Import .ics]
2026-01-26   Republic Day                          holiday      ⋮
2026-03-25   Holi                                  holiday      ⋮
2026-04-14   Ambedkar Jayanti                      holiday      ⋮
2026-05-01   Company shutdown  → 2026-05-03        holiday (3d) ⋮
2026-06-13   Release Saturday                      WORKING      ⋮
───────────────────────────────────────────────────────────────────────────────
⚠ Changing the calendar reschedules 73 auto rows across 4 epics.  [Preview] [Apply]
```

Two things this panel does deliberately:

- **A calendar change is a scheduling change.** Adding a holiday shifts every auto-scheduled row that spans it, which can move dozens of rows across epics. So saving runs the same §7.8 blast-radius preview as any date edit — the exact row count, the epics affected, and any new sprint-end overruns — and waits for confirmation. A holiday quietly appearing and moving a programme plan is exactly the surprise worth one extra click.
- **Multiple calendars** are supported for distributed teams: create a named calendar per region, assign it per workbook or per sheet, and rows schedule against the one that applies. The default is one global calendar, since that covers most cases and more calendars means more ways for two people to compute different end dates.

A year view shows holidays and non-working days at a glance, and the same shading appears on the Gantt timeline (§8.5) so you can see *why* a bar skipped a week.

#### 8 — Health & audit
Connection and token status, outbox depth with stuck-entry inspection and retry, last pull per workbook, SSE client count, DB size and last backup with **Backup now** / **Restore**, rate-limit state, and the `audit_log` viewer filterable by actor, action, object, and date. Spawn ledger (`spawn_record`) is browsable here too — every auto-created Testing and Automation ticket, with its source, actor, and outcome, which is the fastest way to answer "why does this epic have 40 tickets".

## 9. Export / download

Every export runs server-side, streams to the browser, and is also written to `~/.jirasheets/exports/`.

### 9.1 Sheet exports (⬇ on the sheet toolbar)

| Format | Contents |
|---|---|
| **XLSX** | One worksheet per sheet/EPIC. Frozen header, epic metadata block in the first rows, FEAT/TASK indentation preserved via Excel row grouping (collapsible outline), native types (dates as dates, numbers as numbers), Key column hyperlinked to the Jira browse URL, labels comma-joined, `Links` expanded to one `type: url` per line in the cell, a `Close-ready` column from the gate evaluation, autofilter on. Styling mirrors the on-screen column order, widths, and hidden state. |
| **CSV** | The visible grid, flattened; `Level` and `Parent key` columns added so hierarchy survives. Respects active filters/sort; a *Export: visible / all rows* toggle. A blank cell exports as an **empty field, never `FALSE` or `0`** — so the tri-state Commit column (§7.5) round-trips as `committed` / `deferred` / empty rather than collapsing to a boolean. |
| **TSV** | Same as CSV, clipboard-friendly. |
| **JSON** | Full fidelity: sheet, `field_def`s with mappings, rows with both local and remote values, labels, comments, sync state. Round-trips back through Import (§9.4). |
| **Markdown** | Readable summary — epic header, nested FEAT/TASK checklists with owner and status. Good for pasting into a doc or a review. |
| **PDF** | Paginated print of the grid, landscape, repeated headers. Via headless print of a print stylesheet. |

Scope selector: this sheet · selected rows · **entire workbook (all sheets)**. Options: include/exclude comments, include local-only fields, include unlinked rows, resolve user fields to display names vs usernames.

### 9.2 Workbook export
- **XLSX workbook** — one tab per EPIC plus a `_Summary` tab (per-epic rollups: counts by stage, committed-vs-total, committed effort by KPI, owners, target dates) and a `_Fields` tab documenting every column and its Jira mapping.
- **ZIP bundle** — `workbook.json`, `sheets/<epic>.csv`, `comments.jsonl`, `fields.json`, `README.txt`. The portable, diffable form; also the migration format between machines.
- **SQLite snapshot** — `VACUUM INTO` a standalone `.db` of just this workbook, for archival.

### 9.3 Gantt export (⬇ on the Gantt toolbar)
- **PNG / PDF** — the chart exactly as laid out. PDF paginates by date range with the grid columns repeated on every page, which is the form that goes into a status deck.
- **SVG** — vector, for editing in a design tool.
- **XLSX** — one row per item with `#`, predecessors, duration, computed start/end, slack, critical-path flag, stage, owner and slip-vs-baseline, plus a date-matrix block whose cells are filled in the **per-FEAT** colours with a legend (switchable to stage colours). Non-working days and holidays are shaded, so the arithmetic is auditable in the export.
- **JSON** — bars, dependency edges, baseline, and computed critical path, for anything downstream.
- Scope: this epic · selected rows · all epics rolled up. Options: include undated items, include baseline, include dependencies.

### 9.4 Board export (⬇ on the board toolbar)
- **XLSX** — one sheet with a `Column` field per card plus all card fields; a second tab pivoting counts by column × owner and column × label. The active filter set is written into a header block so the export is self-describing.
- **CSV** — flat card list in column + rank order.
- **PNG / PDF snapshot** — the board rendered as laid out, swimlanes and all, for status decks. Headless-render the board route at a fixed width; long boards paginate by swimlane in PDF.
- **JSON** — cards plus the `board_view` filter definition, so a view can be re-created elsewhere.

### 9.5 Import
Counterparts for round-tripping: paste/upload CSV or XLSX into a sheet with a column-mapping step (preview, per-column target picker, dry-run diff showing creates vs updates vs skips before anything is written), and restore from a ZIP bundle or JSON export. Imports land as **unlinked local rows by default** — pushing to Jira stays an explicit, separate action, so no import can silently create hundreds of issues.

---

## 10. Sync engine

### 10.1 Ownership of truth

| Field | Authority |
|---|---|
Issue key, id, issue type, status, resolution, created/updated, changelog | **Jira** (pull only)
Summary, description, assignee, labels, sprint, mapped customfields | **Last writer**, with conflict detection
Row order, sheet grouping, collapse state, column layout | **SQLite** (never pushed)
Local-only fields (Design doc, Co-owner when unmapped), rollups | **SQLite** (never pushed)

### 10.2 Pull
Per sheet: `POST /rest/api/2/search` with `jql = key = <epic> OR "Epic Link" = <epic>`, `fields` = exactly the mapped ids plus `summary,status,issuetype,labels,updated,assignee,<sprint>,<epic_link>`, paged at 100. Incremental runs add `AND updated >= "<last_pull - 2m>"` (2-minute overlap absorbs clock skew). For each issue: match by `issue_id`, write `remote_value` on every mapped cell, and apply to `value` only where `dirty = 0`.

Triggers: sheet open (if stale > 60s), manual **Sync** button, configurable timer (default 5 min while the tab is focused, paused when hidden), and after every successful push. Jira DC webhooks are supported as an optional accelerator when the app is reachable from the Jira host — `POST /api/webhooks/jira` with a shared secret — but polling is the baseline and the app is fully correct without it.

### 10.3 Push (outbox)
A single worker drains `outbox` ordered by `next_attempt_at`, **serialized per `row_id`** (never two in-flight writes to one issue), global concurrency 4, honouring `depends_on` edges for parent-before-child. Each entry carries an `idempotency_key` = hash of (row, kind, payload) so a retry after an ambiguous timeout re-checks Jira (`search` by key or by a reconciliation JQL on summary+created-window) before creating a duplicate. Backoff `2^attempt` seconds, max 5 attempts, then `dead` with a *Retry* in the UI; `429`/`503` respect `Retry-After` exactly and pause the whole worker.

### 10.4 Conflicts
Before a `PUT`, compare the issue's current `fields.updated` with `row.remote_updated_at`. If Jira moved and the local cell is dirty, mark `sync_state='conflict'` and stop — nothing is overwritten. A three-column merge panel (Yours / Jira / Result) resolves per field, with *Take all mine*, *Take all Jira*, and per-row apply. Default policy is configurable (`ask` | `prefer_jira` | `prefer_local`), defaulting to **ask**. Non-conflicting fields in the same row still push.

### 10.5 Offline
All edits commit server-side and queue. A banner shows `Offline — 12 changes queued`; the service worker keeps the grid readable from its last snapshot and buffers edits for replay. Everything in §4 means a restart mid-queue resumes cleanly.

### 10.6 Multi-user concurrency

Two people editing the same sheet is the normal case, not the edge case. Three mechanisms, in order of how often they matter:

**1 — Live updates.** Every client holds an authenticated `GET /api/stream` (SSE) subscription scoped to the workbook. The server broadcasts `cell.patch`, `row.insert|move|delete`, `stage.change`, `comment.new`, `push.progress`, `sync.progress`, and `presence` events. A remote patch lands in the grid immediately with a brief highlight in the author's presence color. There is no polling for other users' work.

**2 — Presence.** The sheet header shows avatars of everyone currently viewing; each person's cell cursor is drawn as a colored outline with their name on the active cell, and a cell someone is actively typing in gets a soft "A. Sharma is editing" badge. Heartbeat every 10s, presence row expires after 30s. This is the cheap mechanism that prevents most conflicts outright — people simply avoid the cell someone else is in.

**3 — Optimistic concurrency, per cell.** Each `cell` carries a `rev`. A write sends `base_rev`; if it no longer matches, the server returns **409** with the current value and author instead of overwriting. The UI then shows `A. Sharma changed this to "Blocked on infra" while you were typing` with *Keep mine* / *Keep theirs* / *Edit again*. Cell granularity means two people editing different columns of the same row never collide at all.

- **Advisory row locks.** Opening the description editor or the row's ⋮ menu takes a 60s advisory lock (`row.locked_by`), shown to others as a lock chip. Advisory, not mandatory — it expires, and an admin can break it — because a hard lock held by someone who closed their laptop is worse than a conflict.
- **Structural edits are serialized.** Row insert / move / delete go through the backend's single write queue, and the fractional `position` index (§4.1) means two simultaneous inserts in the same place both succeed with distinct keys rather than fighting over integers.
- **Undo is per-user.** Your `⌘Z` history contains only your own operations, and an undo whose target has since been changed by someone else prompts instead of silently reverting their work.
- **Whose dirty changes are these.** Dirty cells show the author's color. The §6.6 push preflight names the author of every pending line and offers an **Only my changes** toggle. By default an editor *can* push a colleague's pending edits — it is a shared sheet — but with one caveat stated plainly in the dialog: **the Jira write uses your token, so Jira will attribute it to you.** Set `push_requires_own_changes: true` to forbid it instead.
- **Background pulls use one identity.** Polling cannot depend on who happens to be online, so each workbook has a `sync_identity_user_id` (default: the owner). Its PAT runs the scheduled pulls, and the workbook settings state plainly that the sheet shows what *that* account can see. If its token expires, pulls pause with an admin banner rather than silently going stale.
- **Writes are per-actor.** `outbox.actor_user_id` records whose token each queued write will use, so a write queued before a page refresh still goes out as the right person. A write whose actor's token has since been revoked moves to `failed` with a clear reason — never silently retried as someone else.

---

## 11. Backend API

Session-authenticated, TLS, multi-user. All Jira calls go through here using the acting user's PAT; the browser never holds a token. Every route is authorized server-side against the three layers in §12.1.

```
GET    /api/identity/people                 # the pick-your-name list (§6.1)
POST   /api/identity/claim                  { userId }   → identity cookie
GET    /api/identity/me                     → { user, jiraName, workbooks[] }

POST   /api/admin/login                     { passphrase } → admin session (§6.1)
POST   /api/admin/logout
PUT    /api/admin/passphrase                { current, next }
GET    /api/admin/jira-connection           → { baseUrl, jiraName, fingerprint,
                                              #   expiresAt, verifiedAt }  (never the token)
PUT    /api/admin/jira-connection           { baseUrl?, token }  # validate-then-replace
POST   /api/admin/jira-connection/test      → reachability, version, permissions
GET    /api/admin/jira-connection/rotations

GET    POST            /api/admin/kpis              { label, description, color, scope }
PATCH  /api/admin/kpis/:id                           { label?, description?, color?, position? }
GET    /api/admin/kpis/:id/usage                     → { count, sampleRows[] }
DELETE /api/admin/kpis/:id                           { mode: 'archive'|'reassign'|'clear',
                                                       replacementId? }   # §8.8
GET    POST            /api/admin/labels             { name, description, color, category }
PATCH  /api/admin/labels/:id
GET    /api/admin/labels/:id/usage
DELETE /api/admin/labels/:id                         { mode: 'catalog_only'|'also_jira' }
POST   /api/admin/labels/sync-usage          → SSE   # JQL scan + stray detection
POST   /api/admin/labels/merge                       { fromName, intoId }  → SSE
GET    PUT /api/admin/stage-colors                   # §7.7, contrast-validated
GET    POST PATCH DELETE /api/admin/people           { displayName, jiraName, colorIdx }
POST   /api/admin/people/bulk-match          → Jira user matches
GET    POST            /api/admin/calendars          { name, workingDays, workbookId? }
PATCH  DELETE          /api/admin/calendars/:id
GET    POST            /api/admin/calendars/:id/holidays  { date, endDate?, label, working }
DELETE                 /api/admin/calendars/:id/holidays/:date
POST                   /api/admin/calendars/:id/import     # .ics / CSV / pasted dates
POST                   /api/admin/calendars/:id/preview     → §7.8 blast-radius diff
GET    PUT /api/admin/instance-config                # §14 values
POST   /api/admin/doctor                     → the §14 report  (?apply=true to write)
GET    /api/admin/health                             # outbox, pulls, SSE clients, DB, limits
GET    /api/admin/audit?actor=&action=&since=
GET    /api/admin/spawn-ledger?sourceKey=

GET    /api/stream?workbookId=              # SSE: cell.patch, row.*, presence,
                                            #      catalog.*, push/sync progress
POST   /api/presence                        { sheetId, view, rowId, fieldId, editing }

GET    /api/jira/projects
GET    /api/jira/fields?projectKey=&issueTypeId=
GET    /api/jira/createmeta?projectKey=&issueTypeId=
GET    /api/jira/boards?projectKey=
GET    /api/jira/boards/:id/{configuration|sprints}
GET    /api/jira/users/search?q=
GET    /api/jira/statuses?projectKey=
GET    /api/jira/labels/suggest?q=
GET    /api/jira/issues/:key                            # for link-existing preview

GET    POST            /api/workbooks
GET    PATCH  DELETE   /api/workbooks/:id
POST                   /api/workbooks/:id/redetect-schema
GET    POST            /api/workbooks/:id/fields
PATCH  DELETE          /api/fields/:id
POST                   /api/fields/:id/copy-to           { workbookId }

GET    POST            /api/workbooks/:id/sheets
GET    PATCH  DELETE   /api/sheets/:id
POST                   /api/sheets/:id/create-epic       # push epic to Jira
POST                   /api/sheets/:id/link-epic         { issueKey, importChildren: bool }

GET    POST            /api/sheets/:id/rows
PATCH  DELETE          /api/rows/:id
POST                   /api/rows/:id/move                { parentRowId?, sheetId?, beforeRowId? }
PATCH                  /api/cells                        # batch: [{rowId, fieldId, value}]
POST                   /api/rows/:id/create-in-jira      { cascadeParents: bool }
POST                   /api/rows/:id/link                { issueKey }
POST                   /api/rows/:id/transition          { stage | transitionId, fields?, override? }
GET                    /api/rows/:id/close-gate          → { pass, rules:[{id,label,ok,reason}] }
GET    POST  DELETE    /api/rows/:id/links               # Links cell + Jira remote links
GET    PATCH           /api/workbooks/:id/close-gate     # gate rule config (§7.4)
POST                   /api/workbooks/:id/column-template # save-as / reset-to-defaults (§5.4)
PATCH                  /api/rows/:id/labels              { add: [], remove: [] }
POST                   /api/rows/:id/sprint              { sprintId | null }
POST                   /api/rows/bulk                    { rowIds, op, payload }
POST                   /api/rows/:id/subtask              { summary }           # §6.4
POST                   /api/rows/:id/commit               { committed: true|false|null,
                                                             reason? }  # null = clear, §7.5
POST                   /api/cells/clear                    { cells: [{rowId, fieldId}] }
POST                   /api/rows/:id/spawn-preview        → the two drafts, no writes
POST                   /api/rows/:id/spawn                { templates[], edits } # §7.6
GET    PATCH           /api/workbooks/:id/spawn-rules
GET    PATCH           /api/workbooks/:id/pipeline         # §7.1 stages
GET    PATCH           /api/workbooks/:id/commit-config    # §7.5

POST                   /api/rows/:id/push                 { scope }  # summary|description|eta
                                                                     # |fields|labels|comment
                                                                     # |stage|commit|all
GET                    /api/rows/:id/payload-preview?scope=
POST                   /api/sheets/:id/push               { lines[] }  → SSE  # epic-wide
GET                    /api/sheets/:id/push-preflight      → the §6.6 change list
POST                   /api/board/push                     { boardViewId|filters, lines[] } → SSE
POST                   /api/workbooks/:id/push             { lines[] } → SSE

GET    POST            /api/rows/:id/comments
POST                   /api/rows/:id/comments/refresh
POST                   /api/sheets/:id/comments/refresh   → SSE progress
POST                   /api/workbooks/:id/comments/refresh → SSE progress
GET                    /api/workbooks/:id/activity?since=

POST                   /api/sheets/:id/sync               → SSE progress
POST                   /api/workbooks/:id/sync            → SSE progress
GET                    /api/sync/status
GET                    /api/outbox                        # queue inspector
POST                   /api/outbox/:id/retry
POST                   /api/rows/:id/resolve-conflict     { perField: {fieldId: 'mine'|'jira'|value} }

GET    POST            /api/workbooks/:id/board-views
GET                    /api/board?workbookId=&labels[]=&owners[]=&kpis[]=&sprintIds[]=
                                        &groupBy=&swimlaneBy=&jqlExtra=
POST                   /api/board/refresh         { workbookId, boardViewId|filters,
                                                    mode:'incremental'|'rebuild' } → SSE
GET                    /api/commit-board?workbookId=&labels[]=&owners[]=&kpis[]=&sprintId=
                                          &state=undecided|deferred|committed
POST                   /api/commit-board/commit   { rowIds, committed: true|false|null,
                                                    sprintId?, reason? }
GET                    /api/commit-board/capacity?workbookId=&sprintId=&pendingRowIds[]=

PATCH                  /api/rows/:id/schedule             { predecessors, duration,
                                                             durationUnit, mode, constraint }
POST                   /api/schedule/preview              { edits[] } → full downstream diff
POST                   /api/schedule/apply                { edits[], confirmCrossSheet }
POST                   /api/sheets/:id/schedule/recompute  → SSE   # full-sheet pass
GET                    /api/schedule/graph?workbookId=     → nodes, edges, cycles, slack

GET    POST            /api/gantt-views                    { name, scope, selection,
                                                             groupBy, colorBy, show }
GET    PATCH DELETE    /api/gantt-views/:id
GET                    /api/gantt?viewId=                  # saved view
GET                    /api/gantt?sheetId=&zoom=&from=&to=&rollup=
                                   → bars, derived spans, undated[], dependencies, criticalPath
POST                   /api/gantt/:sheetId/refresh        → SSE   # dates, stages, links
GET    POST            /api/dependencies                  { fromRowId, toRowId, linkType }
                                                          # cycle-checked before the Jira write
DELETE                 /api/dependencies/:id
POST                   /api/gantt/:sheetId/reschedule     { rowId, start, end,
                                                            cascade: bool } → preview|apply
GET    POST            /api/gantt/:sheetId/baselines      { name }
GET                    /api/gantt/:sheetId/baselines/:id/diff
DELETE                 /api/gantt/:sheetId/baselines/:id
POST                   /api/export/gantt                  { sheetId, format, scope, options }

POST                   /api/export/sheet/:id              { format, scope, options } → file stream
POST                   /api/export/workbook/:id           { format, options }
POST                   /api/export/board                  { boardViewId | filters, format }
POST                   /api/import/sheet/:id              multipart + mapping
POST                   /api/backup                        → path
POST                   /api/restore                       multipart
```

`SSE` on long operations so the UI can show `47/120`. Errors return `{ error: { code, message, jiraStatus, jiraErrors, jiraWarnings } }` and the UI surfaces Jira's own `errorMessages`/`errors` verbatim — far more useful than a generic failure toast.

---

## 12. Cross-cutting

**Rate limits & resilience.** Jira DC rate limiting (8.6+) returns `429` with `Retry-After`; honour it exactly, globally pause, and show a banner. Max 4 concurrent Jira requests, 30s timeout, 1 retry on connect/5xx, circuit breaker opens after 5 consecutive failures and retries on a 60s probe.

### 12.1 Multi-user security & permissions

**Transport and sessions.** TLS required (HSTS, no plaintext listener). Cookies `HttpOnly; Secure; SameSite=Lax`, opaque 256-bit ids stored hashed. The identity cookie is long-lived; the **admin** session is 1h idle / 8h absolute and separate, so walking away from an admin tab does not leave the PAT panel open indefinitely. Double-submit CSRF token on every mutating route. Request rate limits per identity and per IP.

**What v1 actually enforces.** Be precise about this rather than implying more: the only enforced boundary in v1 is the **admin passphrase** on `/api/admin/*` and the first-run wizard. Everything else — rows, cells, pushes, transitions, spawns — is open to anyone who can reach the server, which is why §6.1 insists the real gate is your network or reverse proxy. The three-layer model below is specced and partly wired (actors are recorded, roles are stored, routes receive them) but **enforcement of the app-role and workbook-role layers ships in M12** alongside real accounts. Nothing in the UI pretends a role is protecting anything before then.

**Secrets.** Per-user PATs envelope-encrypted as described in §6.1. The KEK comes from `JIRASHEETS_KEK` or a KMS and must not sit on the database volume. Nothing decrypts outside the request that needs it.

**Three-layer authorization,** evaluated as an intersection — the most restrictive wins:

| Layer | Grants | Checked | v1 |
|---|---|---|---|
| **Admin passphrase** | the admin dashboard (§8.8): PAT, KPI/label catalogs, people, pipeline, spawn rules, instance config | separate admin session | **enforced** |
| App role | `admin` vs `member` | `app_user.app_role` | stored, enforced in M12 |
| Workbook role | `owner` › `editor` › `commenter` › `viewer` | `workbook_member` | stored, enforced in M12 |
| Jira permission | create, transition, comment, link, delete | the **service PAT's** permissions | enforced by Jira itself |

The last row shifts meaning under a single service token: Jira's permission check still applies, but it applies to *the PAT*, uniformly for everyone. It is no longer a per-user backstop. That is the second consequence of the one-token model (the first being attribution, §6.1), and it is the reason the app-role layer stops being a convenience and becomes the only per-person control once M12 lands. Authorization, when enforced, is **server-side on every route** — a disabled button is never the control.

**Audit.** `audit_log` records actor, action, object, and before/after for every mutation; `spawn_record`, `commit_log`, and `outbox` each carry `actor_user_id`. A workbook owner can see who changed what, and a user can see their own history. This is the table that answers "who moved this to Done" six weeks later.

**Input and output handling.** Jira HTML (rendered comments, descriptions) is sanitised through a tag allowlist before render. JQL is built through a parameterised builder, never string concatenation of user input. `base_url` is validated as http/https and pinned instance-wide, so no payload can redirect calls to another host. All Jira responses are treated as untrusted data: text inside a comment, summary, or custom field is never interpreted as an instruction — by this app or by anyone reading it through this app.

**Blast-radius guards.** Bulk operations (push all, bulk Done, bulk commit, bulk label) are capped per call with a confirm dialog naming the exact count, and recorded as a single audit entry with its item list. Auto-spawn is idempotent by construction (§7.6). No route can delete a Jira issue without an explicit per-issue confirmation.

### 12.2 Scale

SQLite stays the store of record. One backend process owns the file and serializes writes through an internal queue; WAL gives concurrent readers, so the read path (which is almost everything) never blocks. That holds comfortably for a team of a few dozen concurrent editors — write transactions here are small and short.

The ceiling is a single writer. If concurrent editors or write volume outgrow it, swap `better-sqlite3` for Postgres behind the same Drizzle schema: the identity, membership, presence, outbox, and audit tables are already shaped for it, `rev`-based optimistic concurrency needs no change, and the SSE fan-out moves to `LISTEN/NOTIFY`. Nothing in the UI, field system, Jira adapter, or export code is affected. Horizontal scaling additionally needs sticky sessions or a shared pub/sub for SSE — noted now so the choice is deliberate later rather than a surprise.

**Accessibility & scale.** Full keyboard operation of grid and board; ARIA grid semantics; visible focus; status conveyed by icon + text, not colour alone; dark mode. Grid virtualised (row and column) — target 5,000 rows × 60 columns at 60fps; board virtualised per column, target 1,000 cards. SQLite reads via prepared statements; `cell` is `WITHOUT ROWID` and covered by its PK for fast row hydration. SSE patches are coalesced per animation frame so a colleague's bulk edit cannot thrash the grid.

**The Cloud seam.** Everything Jira-specific lives behind a `JiraAdapter` interface (`createIssue`, `updateFields`, `transition`, `comments`, `search`, `sprints`, `rank`, `fieldSchema`). A `JiraCloudAdapter` later differs in: `/rest/api/3`, `accountId` instead of `name`, ADF comment bodies, `fields.parent` instead of Epic Link, `/search/jql` + `nextPageToken`. No UI, DB, or export code changes.

**Accessibility in a shared room.** Presence colors are paired with names and initials, never color alone; the live-update highlight is a brief outline plus an ARIA live-region announcement, throttled so a busy sheet does not flood a screen reader; and a **Pause live updates** toggle freezes incoming patches for anyone who needs a stable view while reading.

---

## 13. Build order

| M | Deliverable | Proves |
|---|---|---|
| **M0** | **`install.sh --port N`** (§15), `jira.instance.ts` + **`jira:doctor`** (§14), first-run wizard, **service PAT** stored envelope-encrypted + rotation, admin passphrase, field/createmeta discovery, special-field auto-detect | Connection and schema discovery against the real instance — the riskiest unknowns, first, and the thing that makes every later id easy to fix |
| **M1** | SQLite + migrations, workbook/sheet/row/cell CRUD, virtualised **four-level** tree grid, Sheets keyboard model, sheet tabs, multiple workbooks | The spreadsheet is good to use with zero Jira involvement |
| **M2** | Field system: Add-column from Jira, local-only fields, global/level/sheet scope, all field kinds, the §5.4 default set incl. Priority / KPI / Owner / Co-owner / Reviewer / Start / End, templates | The flexibility requirement |
| **M3** | Summary + description editing on every level (§5.5), the ⋮ row action menu, inline dropdowns, **dirty tracking and the three push scopes** (row / epic / board) with preflight and payload preview (§6.5–6.6) | Explicit, reviewable writes — the interaction model everything else hangs off |
| **M4** | Create EPIC / FEAT / TASK / **SUBTASK** in Jira with the §6.4 parentage rules, link-existing, cascade creates, pre-flight validation, outbox | The core integration |
| **M5** | Six-stage pipeline + transitions, Blocked flag, labels delta-write, sprint, **Commit** (§7.5), **close gate + remote links** (§7.4) | Stage movement, the commit boundary, and no-close-without-links |
| **M6** | **Done → Testing + Automation auto-spawn** (§7.6): templates, preview, idempotency ledger, undo, bulk behaviour | The highest-risk write path, built only once the outbox it depends on is proven |
| **M7** | Comments: per-task thread, post, per-task refresh, epic-wide and workbook-wide refresh, Activity panel, FTS | The "what moved" loop |
| **M8** | Kanban board: six columns, swimlanes, committed-only default, label / owner / KPI filters, saved views, drag transitions, rank, card actions + push | The board requirement |
| **M9** | **Admin dashboard** (§8.8): KPI CRUD with safe deletes, label catalog with stray sync and merge, stage colours with contrast validation, people + Jira mapping, instance config UI, health & audit | The team's shared vocabulary is editable without touching code or the database |
| **M10** | **Commit board** (§8.3): two-pane drag, catalog-backed label filter, bulk commit, capacity strip, guard rails | The commitment decision, which is what feeds the Kanban |
| **M11** | **Shared-use concurrency**: identification, SSE live updates, presence and cell cursors, `rev` conflict resolution, audit log (§10.6, §12.1) | Safe for several people in the same sheet |
| **M11a** | **Scheduling engine** (§5.7, §7.8): serial numbers, Predecessors column with FS/SS/FF/SF + lag, Duration, computed End, working calendar + holidays, topological recompute with cycle detection, cross-sheet blast-radius preview, slack and critical path | The arithmetic everything in the Gantt depends on — correct before it is drawn |
| **M11b** | **Gantt** (§8.5): timeline renderer over the existing row model, per-FEAT colours, derived and undated handling, drag-to-reschedule, dependency arrows with types and lag, baselines, PNG/PDF/SVG/XLSX export | The planning and status view, built on the grid rather than beside it |
| **M11c** | **Saved Gantt views** incl. the global FEAT-activity view with cross-epic arrows, shared/personal, per-view baselines | The programme-level picture |
| **M12** | Pull sync, **board ⟳ refresh from Jira**, **Gantt ⟳ refresh**, Jira-conflict merge UI, offline queue, incremental sync | Trustworthy when people also work directly in Jira |
| **M13** | Exports (sheet XLSX/CSV/JSON/MD/PDF, workbook ZIP, commit-board + Kanban XLSX/PNG/PDF with stage colours and KPI pivot), import with dry-run, backup/restore | The download requirement |
| **M14** | Settings, a11y pass (colour + icon + text, contrast tests), perf pass, error-message polish | Ship |
| **M15** *(deferred)* | Real app accounts: passwords or SSO, enforced app and workbook roles | Only when the network-layer gate (§6.1) stops being enough |

**M0–M4 is the thin vertical slice worth building first:** doctor resolves your real field ids, one workbook, one epic sheet, edit a summary and description, push them explicitly, and create a FEAT and a TASK in Jira with the right Epic Link and Sprint. Everything after that is additive.

Two sequencing notes that are deliberate rather than arbitrary. **Auto-spawn (M6) comes after the outbox is proven (M4–M5)** — it is the one feature that creates issues without a human clicking create, so it should sit on machinery that has already been exercised. And **multi-user (M9) lands after the core feature set works**, because every concurrency mechanism in §10.6 is easier to reason about against behaviour you can already demonstrate. M9 is not a rewrite: the schema, attribution columns, and SSE channel are in place from M1, so it is additive by construction.

---

## 14. Instance config — one file of placeholders

You said you'll fix several ids once you're in front of the real Jira. So every instance-specific value is a **named placeholder in a single file**, never scattered through the code. Wiring this to your Jira is one file edit plus one command.

`config/jira.instance.ts` — the only file you should need to touch:

```ts
/**
 * EVERY __TODO_*__ below must be replaced before first use.
 * Run `npm run jira:doctor` after editing — it validates each value against the
 * live instance and prints what is still wrong. Nothing here is read at runtime
 * until doctor passes, so a half-filled file fails loudly at boot, not silently
 * at the first create.
 */
export const JIRA_INSTANCE = {
  baseUrl: '__TODO_BASE_URL__',            // https://jira.corp.example.com
  projectKey: '__TODO_PROJECT_KEY__',      // PROJ
  boardId: '__TODO_BOARD_ID__',            // numeric, from /rest/agile/1.0/board

  /** Issue types — numeric ids, NOT names. doctor prints the full list. */
  issueTypes: {
    epic:       '__TODO_ISSUETYPE_EPIC__',
    feat:       '__TODO_ISSUETYPE_FEAT__',       // "Feature" or "Story"
    task:       '__TODO_ISSUETYPE_TASK__',
    subtask:    '__TODO_ISSUETYPE_SUBTASK__',    // must have subtask: true
    testing:    '__TODO_ISSUETYPE_TESTING__',    // §7.6 spawn
    automation: '__TODO_ISSUETYPE_AUTOMATION__', // §7.6 spawn
  },

  /** Special Greenhopper fields. doctor auto-detects these by schema.custom —
   *  leave them as-is and it will fill them in for you (§6.3). */
  specialFields: {
    epicLink:   '__TODO_CF_EPIC_LINK__',   // gh-epic-link
    epicName:   '__TODO_CF_EPIC_NAME__',   // gh-epic-label
    sprint:     '__TODO_CF_SPRINT__',      // gh-sprint
    flagged:    '__TODO_CF_FLAGGED__',     // Blocked flag (§7.1)
    storyPoints:'__TODO_CF_STORY_POINTS__',
  },

  /** Your own custom fields. Set to null to keep the column local-only. */
  customFields: {
    coOwner:   '__TODO_CF_CO_OWNER__',     // or null
    reviewer:  '__TODO_CF_REVIEWER__',     // or null
    startDate: '__TODO_CF_START_DATE__',   // or null
    endDate:   '__TODO_CF_END_DATE__',     // or null → falls back to duedate
    designDoc: '__TODO_CF_DESIGN_DOC__',   // or null
    kpi:       '__TODO_CF_KPI__',          // or null  (§5.6)
    commit:    '__TODO_CF_COMMIT__',       // or null  (§7.5 uses a label by default)
  },

  /** Status ids per pipeline stage (§7.1). In stage_mode 'derived' only the
   *  first three are required. doctor prints every status in the workflow. */
  statuses: {
    toStart:        ['__TODO_STATUS_TO_START__'],
    inProgress:     ['__TODO_STATUS_IN_PROGRESS__'],
    done:           ['__TODO_STATUS_DONE__'],
    testingPending: ['__TODO_STATUS_TEST_PENDING__'],   // stage_mode 'status' only
    testingDone:    ['__TODO_STATUS_TEST_DONE__'],      // stage_mode 'status' only
    automationDone: ['__TODO_STATUS_AUTOMATION_DONE__'],// stage_mode 'status' only
  },

  /** Issue link type NAMES, exactly as /rest/api/2/issueLinkType reports them. */
  linkTypes: {
    testedBy: '__TODO_LINKTYPE_TESTED_BY__',   // often "Tested By" or "Relates"
    relates:  '__TODO_LINKTYPE_RELATES__',
  },

  /** Close gate (§7.4) */
  gerritBaseUrl: '__TODO_GERRIT_BASE_URL__',   // anchors the gate's URL regex
  designDocHosts: ['__TODO_DESIGN_DOC_HOST__'],// e.g. confluence.corp.example.com

  /** KPI option list (§5.6) */
  kpiOptions: '__TODO_KPI_OPTIONS__',          // [{ id, label, color }, …]

  /** Working calendar (§7.8, §8.8). Weekends are non-working by default. */
  workingDays: [1, 2, 3, 4, 5],                // ISO weekdays; change if not Mon–Fri
  holidays: '__TODO_HOLIDAYS__',               // ['2026-01-26', …] or import .ics in the UI

  /** Scheduling dependency mirroring (§7.8) — off by default */
  mirrorDependenciesToJira: false,
  dependencyLinkType: '__TODO_LINKTYPE_BLOCKS__',
} as const
```

### What makes the fixing easy

1. **One grep finds everything left to do.** `grep -rn '__TODO_' config/` is the complete checklist. CI fails if any `__TODO_` survives outside `jira.instance.ts`.
2. **`npm run jira:doctor`** connects with your PAT and, for each placeholder: resolves it if it can, validates it if it's filled, and prints the candidate list if it can't. Typical output:

   ```
   ✓ baseUrl                 https://jira.corp.example.com  (Jira 9.12.4 DC)
   ✓ projectKey              PROJ — "Platform"
   ✓ specialFields.epicLink  customfield_10008   (auto-detected: gh-epic-link)
   ✓ specialFields.sprint    customfield_10004   (auto-detected: gh-sprint)
   ✗ issueTypes.feat         __TODO_ISSUETYPE_FEAT__
       candidates: 10100 Feature · 10001 Story · 10002 Task
   ✗ linkTypes.testedBy      __TODO_LINKTYPE_TESTED_BY__
       candidates: "Tested By" · "Relates" · "Blocks" · "Cloners"
   ⚠ customFields.reviewer   null → "Reviewer" column will be local-only
       (board cannot filter on it via JQL — see §8.4)

   6 resolved · 2 unset · 1 warning      next: fill the 2 ✗ above and re-run
   ```
3. **`npm run jira:doctor -- --write`** writes back everything it could auto-detect, so in practice you hand-fill only the handful it genuinely cannot guess (issue types, link type names, Gerrit URL, KPI list).
4. **Typed placeholders.** `__TODO_*__` is a branded TS type that is *not* assignable to the real id type, so a forgotten placeholder is a **compile error**, not a runtime 400 from Jira.
5. **Runtime guard.** The backend refuses to start with unresolved placeholders in a non-dev environment, naming each one. In dev it starts with a loud banner and disables only the features that depend on the missing values — so you can build the grid before you've finished wiring Jira.
6. **The UI is the other path.** Everything in this file is also editable in Workbook settings and persisted to SQLite, which **overrides** the file. The file is the convenient bootstrap and the reproducible default; the database is the source of truth once set. So you can equally skip the file and click through setup — §8.1's wizard writes the same values, and §6.3's **Re-detect Jira schema** refreshes the auto-detectable ones at any time.

---

## 15. Installation — one script, one parameter

```bash
./install.sh --port 8080
```

That is the whole install. One script, idempotent, re-runnable for upgrades, and the port is a parameter rather than something baked in — because 3000 is always already taken by something.

### Parameters

Precedence: **CLI flag → environment variable → `.env` → default.**

| Flag | Env | Default | |
|---|---|---|---|
| `--port N` | `PORT` | `8080` | the only parameter most installs need |
| `--host ADDR` | `HOST` | `0.0.0.0` | `127.0.0.1` to bind locally only |
| `--data-dir PATH` | `JIRASHEETS_DATA_DIR` | `./data` | SQLite file, backups, exports |
| `--jira-url URL` | `JIRASHEETS_JIRA_URL` | *(prompt)* | |
| `--jira-pat TOKEN` | `JIRASHEETS_JIRA_PAT` | *(prompt, hidden)* | consumed once, then encrypted (§6.1) |
| `--admin-password PW` | `JIRASHEETS_ADMIN_PASSWORD` | *(prompt, hidden)* | gates the admin dashboard (§8.8) |
| `--kek KEY` | `JIRASHEETS_KEK` | *(generated)* | token-encryption key |
| `--project KEY` | — | *(optional)* | seeds the first workbook |
| `--tls-cert`, `--tls-key` | — | *(none)* | omit when terminating TLS at a proxy |
| `--service systemd\|launchd\|none` | — | auto-detected | install as a managed service |
| `--non-interactive` | `CI=1` | off | fail on any missing value instead of prompting |
| `--dry-run` | — | off | print the plan, change nothing |
| `--upgrade` | — | auto | skip setup, run migrations only |

A second instance on another port is just a second `--port` and `--data-dir`.

### What the script does

```
./install.sh --port 8080

  ✓ Preflight            node 20.11 · npm 10.4 · git 2.43 · 4.2 GB free · port 8080 free
  ✓ Dependencies         npm ci  (412 packages, 38s)
  ✓ Build                vite build + tsc  (14s)
  ✓ Secrets              KEK generated → data/.kek (0600)   ⚠ back this up (§6.1)
  ✓ Database             data/jirasheets.db created · 23 migrations applied · WAL on
  ? Jira base URL        https://jira.corp.example.com
  ? Jira PAT             ••••••••••••  → verified as R. Kumar · Jira 9.12.4 DC
  ? Admin password       ••••••••      → argon2id, stored hashed
  ✓ Schema discovery     jira:doctor — 11 resolved, 4 need you  →  /admin/instance-config
  ✓ Calendar             Mon–Fri working, weekends off (§8.8 to add holidays)
  ✓ Service              systemd unit jirasheets.service · enabled · started
  ✓ Health               GET http://localhost:8080/healthz → 200 in 180ms

  Open  http://localhost:8080          Admin  http://localhost:8080/admin
  Next  finish the 4 unresolved Jira ids in the admin dashboard, then create a workbook.
```

Eight properties it holds to, each because the alternative is a bad afternoon:

1. **Preflight before mutation.** Node version, disk space, write permissions, and **port availability** are checked first. A port already in use fails immediately naming the process holding it, rather than after a four-minute build.
2. **Idempotent.** Re-running detects an existing install and switches to upgrade: back up the database (`VACUUM INTO`), apply only new migrations, rebuild, restart. Existing secrets, PAT, and data are left alone. Re-running after a failure resumes rather than starting over.
3. **It generates the KEK and tells you to back it up.** The token-encryption key (§6.1) is created if absent, written `0600`, and the script says plainly that losing it means re-entering the Jira PAT — a warning at install is worth more than a recovery doc nobody reads.
4. **Non-interactive works.** With every value supplied by flag or env and `--non-interactive`, it runs unattended for Ansible, CI, or a container build, failing loudly on anything missing instead of hanging on a prompt.
5. **The port propagates everywhere it needs to.** `.env`, the service unit, the CSP/CORS origin, the health check, and the printed URLs all come from the one value, so there is no second place to remember to change.
6. **It ends with a real health check**, not "done". `GET /healthz` must return 200, and a failure prints the last 40 log lines plus the likely cause.
7. **It says what is still unfinished.** The §14 doctor runs as the last setup step and the script exits naming how many Jira ids remain and where to resolve them — so "installed" never gets confused with "configured".
8. **`--dry-run` prints the plan and changes nothing**, which is how you check it against a locked-down host before running it for real.

### Docker, as an alternative

```bash
PORT=8080 docker compose up -d
```

Same parameters as environment variables, with `data/` as the only volume. The image runs as a non-root user and ships no secrets; the KEK and PAT are supplied at run time. Published as a single image so an upgrade is a tag bump plus the same migration path.

### Operating it

- **`./install.sh --upgrade`** — backup, migrate, rebuild, restart. The backend refuses to start against a database newer than its own schema version (§4), so a rollback fails safely instead of corrupting data.
- **`npm run jira:doctor`** — re-validate the instance config any time (§14).
- **`npm run backup`** / **`npm run restore -- <file>`** — wrap the §4.2 paths; the admin dashboard exposes both.
- **`./uninstall.sh`** — stops and removes the service, and **keeps `data/` by default**, requiring `--purge` to delete it, named explicitly with the directory path.
- **Behind a reverse proxy** (which §6.1 recommends, since v1 has no app login): the script prints a ready-to-paste nginx and Caddy block for your chosen port, with the SSE endpoint's buffering disabled — the one proxy setting that silently breaks live updates if missed.

---

## 16. Open questions

Ranked by how much they change the build. Everything here has a working default in the spec — these are the ones worth a few minutes with the real Jira in front of you. §14's `jira:doctor` answers most of 4–9 mechanically.

**Decisions that change the shape of the app**

1. **`stage_mode`: `derived` or `status`?** (§7.1) Default `derived` needs nothing from your Jira admin — a task ends at Done and the spawned Testing/Automation tickets *are* the last three columns. `status` means a single ticket walks all six stages, which needs new statuses and transitions added to the workflow. If you want `status`, start that admin request now; it's the longest lead time in the project.
2. **Commit storage: label, custom field, or local?** (§7.5) Default is a Jira `committed` label so the board filters server-side in JQL. Local-only works but is invisible to anyone outside the app and forces client-side filtering.
3. **Is one-token attribution acceptable?** (§6.1) Every Jira change will show **your** name, since your PAT does all the writing. The spec mitigates this — comments carry `*A. Sharma* (via JiraSheets):`, and the app's own audit log records the true actor — but if Jira-side attribution matters to your team, switching to per-user PATs is a contained change (`outbox.actor_user_id` already picks the token). Worth deciding before M5, not after.
4. **Where does the access gate live?** (§6.1) With no app login in v1, anyone who reaches the URL can write to Jira through your PAT. Internal network only is the minimum; reverse-proxy SSO, basic auth, or an IP allowlist takes minutes and needs no app changes. Which one?
5. **Whose PAT, and will it outlive the project?** A personal PAT tied to your account means the app stops working if you leave or rotate it; a dedicated service account avoids that. Also: what expiry, since the app will nag from 14 days out.
6. **Colours for the three QA stages** (§7.7) — your four are set (white / yellow / green / red). I filled in testing pending = orange, testing done = blue, automation done = purple so the pipeline reads as a progression. Swap freely; they're tokens in the admin dashboard.

**Instance facts `jira:doctor` will resolve or list for you**

7. **FEAT issue type** — what is it actually called, and is it a real hierarchy level above Task or a sibling? (A4/A5)
8. **Sub-task type enabled?** If the project has none, `+ Add subtask` stays hidden (§6.4).
9. **Owner / Co-owner / Reviewer / Start / End / KPI** — which exist as Jira custom fields and which should be local-only? Local-only means the board can't filter on them via JQL (§8.4) and nobody outside the app sees them.
10. **Issue link type names** for the spawn links — "Tested By" exists in some instances and not others (§7.6).
11. **Jira DC version** — need ≥8.14 for PATs; below that it's Basic auth.

**Local conventions to confirm**

12. **Gerrit base URL** so the close gate's regex anchors to your host, and whether the Jira↔Gerrit plugin is installed (it would let the gate read dev-status directly instead of relying on pasted links) (§7.4).
13. **Design doc** — Jira URL customfield, a sheet-local column, or a `design`-typed row in `Links`? The gate reads all three; picking one keeps the data in one place.
14. **Tri-state Commit** (§7.5) — I read "commit to blank" as wanting a third, blank/undecided state distinct from an explicit "not committed", with `Delete` clearing the cell back to it. If you meant something else, say so; it's a small change. Note that in `label` mode Jira can only show two states, so blank-vs-deferred stays local unless you use a 3-option select field.
15. **Seed catalogs** (§8.8) — your starting KPI list and label list. Both are fully editable in the dashboard afterward, so a rough first pass is fine. Also whether KPI should be mandatory to commit (`require_on_commit`) and whether ad-hoc off-catalog labels are allowed (`labels.allow_adhoc`, default off).
16. **Mirror dependencies to Jira?** (§7.8) Dependencies now live in the app (`row_dependency`) because Jira cannot express SS/FF/SF or lag. Mirroring the plain "A blocks B" part to Jira links is **off by default** — do you want it on, so people in Jira see the dependency exists? If yes, which link type (`Blocks` is the default; some instances use `Depends on`).
17. **Holiday list** (§8.8) — send your holiday dates, or an `.ics`/CSV, and the calendar is one import. Weekends are already non-working by default; is your working week Mon–Fri, and does any team need a separate regional calendar?
18. **Predecessor reference style** (§5.7) — the editor accepts a local serial (`6`), a cross-sheet code (`UA!12`), and a Jira key (`PROJ-461`). Is there a sheet short-code convention you want, or should it auto-derive from the epic summary?
19. **Priority** — the project's Jira priority scheme as-is, or a reduced P0–P3 set mapped onto it?
20. **Spawn templates** — are two (testing, automation) right, and sibling tasks or sub-tasks of the source? The default now prompts **separately for each** (`confirm_mode: per_template`); `combined` or `never` are the alternatives.
21. **Board type** — Scrum or Kanban? Sprint-on-create assumes Scrum with a sprint field on the create screen.
22. **Deployment host** (§15) — which machine, and is there a systemd/launchd service manager, or would you rather run the Docker path? Also: TLS at the app or at a proxy, and which port you want as the default.
23. **Scale** — rough rows per epic and epics per project, so the virtualisation targets are set right.

---

## 17. As built — v1 demo (December 2026)

The sections above are the plan. This section records what actually shipped,
where reality intentionally diverged, and why. Everything below is running,
exercised in a live browser, and covered by the automated suites in `tests/`.

### 17.1 Name and identity

The product shipped as **Chia** (brand block above the sheet rail). The repo
and service identifiers remain `jira-sheets` / `com.jirasheets.app`.

### 17.2 Stack — leaner than specced

A3 planned React + TanStack + better-sqlite3 + Drizzle. The build dropped all
of it:

| Specced | Shipped | Why |
|---|---|---|
| React + TanStack | one vanilla-JS SPA (`src/web/workspace.js`) | no build step, no supply chain, instant loads |
| better-sqlite3 + Drizzle | Node ≥22.5 built-in `node:sqlite`, hand-written numbered migrations (001–010) | zero native deps; `npm ci` can never fail on a compiler |
| ts-node/tsc build | `--experimental-strip-types` + `erasableSyntaxOnly` | TypeScript types with no emit step |

Runtime dependencies are exactly two: `fastify`, `@fastify/cookie`.

### 17.3 Security model as implemented

- Jira PAT and GitHub token are **write-only**: envelope-encrypted (per-record
  AES-256-GCM DEK wrapped by the KEK at `data/.kek`, mode 0600) and no route
  at any privilege returns them — status endpoints expose fingerprint and
  expiry only. Log redaction is by registered secret value, not pattern.
- Admin credentials (default `panacea`/`panacea`, scrypt-hashed) exist **only**
  on the admin dashboard; the rest of the app is deliberately login-free (A2c).
- The GitHub token is installed by `install.sh` (prompted alongside Jira), is
  verified against the expected login **before** sealing, and never has a UI
  field while healthy — only absent/expired/rejected states render the
  one-shot entry, and `POST /api/setup/git-token` 409s forever after first use.

### 17.4 Behavioral deltas vs the plan

- **Hierarchy hard rule**: EPIC→FEAT only; FEAT→TASK/SUBTASK; TASK→SUBTASK;
  enforced server-side (409 `bad_nesting`) and mirrored in `allowedChildren`
  in the bootstrap payload. FEAT creation asks for a description only — never
  a duration (FEATs/EPICs always roll up).
- **Done flow**: the close gate asks for the GitHub/code link *at the moment
  of marking Done* (skipped if evidence already exists), then offers the
  Testing and Automation spawns with **separate prompts each**; the spawn
  ledger makes creation idempotent and remembers explicit skips.
- **Comments**: always attributed to the service-token account — the "posted
  as" selector was removed because Jira DC attributes REST calls to the PAT
  user regardless. The standup tick (`clear status`) is one-click and
  non-destructive, available on the sheet and the kanban board; a global
  clear-all exists too.
- **Executive story**: the top of the kanban is **hand-written** (max 4 lines,
  collapsible) — deliberately not generated. Pinning is a separate concept:
  📌 on every card plus a dedicated Pinned board (pins show regardless of
  commit state).
- **Scheduling**: Smartsheet semantics as specced (§7.8) with inclusive
  working-day arithmetic, implicit FS on the predecessor's end date, and
  **latest-of-multiple-predecessors drives the date** (the driving edge is
  flagged in the API and UI). Start/End are both editable; editing End derives
  Duration. Cycles are refused *before* any write, with the loop named.
  Parent rollup is skipped when a parent carries its own duration. Slack and
  the critical path use a dependency-type-aware backward pass. The Gantt
  filter bar (Epics ▾ / FEATs ▾ checkbox dropdowns, labels, owners) is pinned
  to the bottom of the tab and stays visible even with zero results.
- **Scoping sentinel**: every epic/FEAT checkbox filter distinguishes "empty =
  everything" from "**explicitly none**" (`-1` sentinel) — Uncheck-all shows
  an empty board/Gantt rather than silently showing everything. Filter state
  persists per browser (`localStorage`, `chia.filters.v1`), so a JAN-2027
  dashboard is still the JAN-2027 dashboard on revisit.
- **Exports**: strictly per-tab (`view=board|pinned|commit`), full-fidelity
  (comments, descriptions, dates, date-missed, tested, labels, tri-state
  commit as words, predecessors, links, every custom column, inherited values
  marked). Because automation browsers hijack downloads, `?save=1` makes the
  server itself write the file to `~/Downloads` and report the absolute path.
- **Jira integration surface**: `GET /api/push/payloads` renders the entire
  local diff as Jira DC REST v2 JSON (method/path/body per operation) with
  `__TODO_*__` placeholders for unresolved instance config — integration is
  copy-paste or pipe, no SDK needed.
- **Component / sub-component**: accepted at connect time (install prompt and
  `/api/setup/jira`), stamped on each new epic, inherited downward until a row
  overrides (§5.7 as planned).
- **Month labels**: bulk add (`JAN-2027 FEB-2027 …`) in the admin dashboard;
  catalog-only enforcement on rows with per-label rejection reporting.
- Removed on request during iteration: review column, Slack (messaging)
  column, P99 latency column, "on critical path" stat chip, the not-committed
  board toggle, kanban highlight feature (migration 008 replaced it with the
  executive story).

### 17.5 Deployment as implemented

`install.sh` is the one script (§15): port parameter; Jira URL/project/email/
PAT prompts; component/sub-component; GitHub username+token (verified before
sealing; after first install it rotates via the admin API); optional demo
seed; health gate. Persistence across reboots is a **launchd user agent**
(`com.jirasheets.app`, RunAtLoad + KeepAlive, absolute npm path) rather than
systemd, matching the macOS deployment host. Data lives in `data/`
(SQLite WAL + `.kek`); `npm run backup` uses `VACUUM INTO`.

### 17.6 Verification

- `npm test` — 106 tests across six suites: working-day engine units
  (`unit.schedule` — holidays, working weekends, six-day weeks, milestones,
  long spans), security primitives (`unit.security` — envelope
  seal/open/tamper, KEK lifecycle + 0600 perms, scrypt passwords, the
  registered-value log redactor), the Jira push compiler (`mapping` —
  multi-call groups, per-type rules, issuelink/customfield retargeting,
  required-field enforcement over the API), the API integration suite
  (`api` — nesting law, tri-state commit, close gate + spawn ledger, cycle
  refusal, latest-predecessor wins, `-1` sentinel for epics AND feats,
  export fidelity, payload shape, admin gating, secret non-leakage) and
  both MCP transports (`mcp` — handshake, registry parity, Jira-key
  addressing, isError semantics), and a coverage-expansion suite (`api2` —
  resolver edges, admin session/people/fields/KPI CRUD, blocked and delete
  flows, spawn-skip, schedule preview non-mutation, gantt filters, export
  formats, comment deletion). Writing `api2` caught a real bug: the Done
  spawn offer ignored `skipped` ledger entries, so declining follow-ups
  did not silence the prompt — fixed, with the test pinning it.
- `npm run test:ui` — renders the real SPA in headless Chrome (JS executed)
  and asserts the visible shell: brand, every tab, the grid, stage pipeline,
  export control, and an empty error bar.
- The suites run in release loops before every push (50× at v1, 20× after
  the MCP/mapping wave) — all green, zero flakes observed.
- Documentation: `docs/API.md` (full endpoint reference) and `docs/UI.md`
  (per-tab guide).

### 17.7 Jira integration: per-type mapping + push compiler (December 2026)

The Jira write path was redesigned around one principle: **Chia never assumes
a field exists in Jira.**

- **`config/jira.mapping.ts` — one mapping per item type.** EPIC, FEAT, TASK
  and SUBTASK each carry their own complete rule set, because the same Chia
  field lands differently per type (an EPIC design doc → a "Design doc / PRD:"
  comment; a TASK link → an evidence comment) and mandatory fields differ per
  type and per company. Target kinds: native `field`, `namefield` ({name}),
  `customfield` (`__TODO_*__` until `jira:doctor` fills it), `label`
  (templated fold into labels), `comment`, `transition`, `issuelink`, or
  `skip` with the reason reported. First matching rule per type wins.
- **The push compiler** (`src/server/jira/compile.ts`, pure function) expands
  ONE Chia change into an ORDERED GROUP of Jira DC REST v2 calls: a new task
  carrying a link is ① `POST /issue` ② `POST /issue/{key}/comment`, same
  group, explicit `seq`, each op tagged with the Chia fields that produced it.
  `GET /api/push/payloads` returns `groups` + flat `operations` + a `skipped`
  report; `GET /api/push/mapping` returns the live contract.
- **Mandatory fields (company-specific).** A rule's `required: true` makes
  that field mandatory at creation for its type: `POST /api/rows` (and
  `POST /api/sheets` for epics) refuses with **400 `missing_required`**
  until the field arrives in the new `fields` body param. Inheritable fields
  (component/sub-component) count as satisfied when the EPIC provides them.
  Admins override per level at runtime via `PUT /api/admin/required-fields`
  without touching the file; `GET /api/required-fields` and the bootstrap
  payload expose the effective lists to the UI and MCP.
- **Boards**: the kanban is now the landing view, and Kanban / Pinned /
  Commit board gained the same FEATs ▾ checkbox dropdown as the Gantt
  (`featIds` param, `-1` sentinel, per-tab exports honor it).

### 17.8 MCP integration (December 2026)

Chia speaks the Model Context Protocol, so Claude Code / Claude Desktop / any
MCP host drives the planner through typed tools instead of raw HTTP:

- **Two transports, one registry** (`src/mcp/tools.ts`, zero-dependency):
  a stateless streamable-HTTP endpoint `POST /mcp` inside the app (Fastify
  inject, no network hop; GET/DELETE → 405) and a stdio twin (`npm run mcp`,
  `CHIA_URL` env). Registry parity is test-enforced.
- **39 tools** covering the whole public API — discovery (`list_sheets`,
  `get_rows`, `resolve_key`, close gate, predecessor candidates), sheet/row
  CRUD with `fields{}` and required-field enforcement, stage/commit/blocked/
  pin/labels/links, spawns + skip, comments + the standup tick, scheduling +
  dependencies, boards (with `featIds`/`commit`/`summary`), gantt, story,
  exports, Jira payloads/mapping/required-fields, git status/commits.
- **Jira-key addressing everywhere**: `key`/`parentKey`/`succKey`/`predKey`
  take issue keys, sheet short codes or sheet names, resolved through
  `GET /api/resolve` (case-insensitive). Ids never have to leave the app.
- API failures surface as readable `isError` tool results (the nesting rule,
  the named cycle), never protocol errors. Admin mutations are deliberately
  NOT exposed, and no tool returns credential material.
- Full reference: `docs/MCP.md`.

### 17.9 Board & Gantt refinements (December 2026)

- **Kanban dashboard strip**: stat tiles above the columns — Total, one tile
  per stage (stage-colored), Done-% (done + testing done + automation done),
  and Blocked / Date missed / Due soon tiles when nonzero. Numbers always
  describe the FILTERED view; `/api/board` returns the same `summary` block
  for API/MCP consumers. Collapsible like Top items (▸/▾, persisted), with a
  one-line peek ("10 total · 60% done · 1 blocked") when collapsed.
- **Savable Commit filter**: ✓ Committed / ○ Deferred / — Blank checkboxes on
  the Kanban, Pinned and Commit boards (`commit=` param everywhere incl.
  exports). An explicit choice overrides each board's default — the kanban's
  committed-only rule and the pinned board's any-state rule. Persisted in
  `chia.filters.v1`; "clear all" resets to defaults.
- **Gantt toolbar simplification**: the Critical path and Slack toggles and
  the manual colour switcher (per-stage / per-owner modes) were removed as
  redundant. Critical-path highlighting is always on; bar colour follows the
  scope automatically (per FEAT inside one epic, per EPIC in the global
  rollup) with the legend matching; only the Dependencies overlay remains a
  toggle, next to day/week/month zoom.

### 17.10 Auto month labels (December 2026)

Dates map to month labels automatically: a task STARTING `2026-12-01`
carries `dec-2026` — or `pan-dec-2026` with the prefix (`pan`) set in the
admin dashboard's Labels panel. The basis is configurable: **start month is
the default** (the planning question is "when does this begin"); switch to
end-month for due-date bucketing. Enabled + prefix + basis live in
`app_setting month_labels`; the sync runs at the end of every scheduling
recompute, so the label FOLLOWS the date whenever scheduling moves it, and
a basis flip re-stamps every managed label in place. Rules:
tasks/subtasks only (FEAT/EPIC spans roll up); only labels exactly matching
the configured lowercase format are managed — hand-added labels (JAN-2027
style) are never touched; needed catalog entries are auto-created
(category `month-auto`) so the catalog-only rule and every label filter
keep working; switching the prefix strips the old prefix's labels and
re-stamps. **A prefix is required: with no prefix, nothing is stamped** — an
unprefixed `dec-2026` would be indistinguishable from a hand-made label,
so the feature only acts when a prefix marks its territory (and clearing
the prefix strips its old stamps). API: `GET/PUT /api/admin/month-labels`
(prefix validated to Jira label rules). Engine:
`syncMonthLabels`/`clearMonthLabels` in schedule.ts, invoked from
`recompute()`.

### 17.11 Hour durations (December 2026)

Durations may be entered in **hours**: `durationUnit: 'h'` on the schedule
PATCH (the Dates dialog accepts `12h`). Hours convert to calendar spans at
the admin-configurable working-day length (`GET/PUT /api/admin/work-hours`,
`hoursPerDay` 1–24, default 8): 12h at 8h/day spans 2 days, at 12h/day one
day; 0h is a milestone; any positive hours span at least one day; hour
spans skip weekends/holidays like any working-day span. Dates stay
day-granular — hours refine the estimate, not the calendar. Changing the
working-day length recomputes immediately. Editing a row's END date
returns it to day units (that is what the dates say). Entry accepts every
form — `5`, `5d`, `3ed` (elapsed days), `12h`, and combined `1d4h` (folded
into hours at the working-day length; the bootstrap payload carries
`hoursPerDay` so the client can fold) — in both the Dates dialog and row
creation (`POST /api/rows` takes `durationUnit` too). Engine:
`durationDays`/`hoursPerDaySetting` in schedule.ts; `DurUnit = d | ed | h`.

---

### 17.12 Live Jira apply and Git polling (December 2026)

`POST /api/push` and `POST /api/push/apply` replay compiled groups when a
verified service PAT is stored. Demo mode still returns 409 / the simulated
payload and never calls Jira. The engine (`src/server/jira/apply.ts`) walks
groups in appearance order and `seq` order inside a group, substitutes
`{createdKey}`, skips a group whose Jira `updated` is newer than
`row.remote_updated_at`, and fails an op that still contains a `__TODO_*__`
placeholder by naming it. 429/5xx back off. A failed group does not clear
that row's dirty flags; other groups continue. Outcomes land in `sync_log`
and `outbox`.

`POST /api/pull` merges summary, description, labels, status→stage, and
comments (author + `jira_created_at`). Dirty local fields are kept.

The git scheduler still wakes every minute. `parseRepo` now also reads pull
requests. Keys are taken from commit messages, PR titles, PR bodies, and
branch names. A merged PR is stored with `is_merge=1` and attached as a
`pr` link, which the close gate already accepts. A 401 still marks the token
dead.

## 18. Rebuild blueprint — reimplement Chia from this document

Everything needed to rebuild the system from scratch, with §1–§16 as the
original design, §17 as the as-built deltas, and three normative companions:
**docs/API.md** (every endpoint, bodies, errors), **docs/UI.md** (every
screen and behavior), **docs/MCP.md** (the tool contract). Where this
section and §1–§16 disagree, THIS section and the companions win — they
describe what is actually running and tested.

### 18.1 Runtime contract

- Node ≥ 22.5. Runtime dependencies: exactly `fastify` + `@fastify/cookie`.
  TypeScript runs via `--experimental-strip-types` with `erasableSyntaxOnly`
  (no enums, no ctor-param properties, types must be erasable). No build step.
- Storage: built-in `node:sqlite`, WAL mode, numbered idempotent migrations
  (`001…010`), `VACUUM INTO` backups, refuse-boot on a future schema version.
- One process serializes writes; readers are concurrent. Scale ceiling ≈ a
  few dozen concurrent editors; past that, swap Postgres behind the same
  schema.

### 18.2 File map (what each file owes the system)

```
config/jira.instance.ts   every instance-specific Jira id as __TODO_*__ + unresolved()
config/jira.mapping.ts    THE integration contract: per-type field mapping + required flags (§17.7)
install.sh / uninstall.sh one-script install: port param, Jira+GitHub prompts, launchd agent, health gate
src/server/
  index.ts                boot order: open DB → migrate → consume bootstrap env (Jira PAT,
                          git token, component) → seed admin login → CSP headers → register
                          routes (health, setup, demo, data, mutate, admin, git, mcp, static)
  env.ts                  flag → env → .env → default resolution (PORT, JIRASHEETS_DATA_DIR…)
  log.ts                  registered-secret redactor (§18.6) + leveled JSON logging
  crypto/envelope.ts      per-record DEK (AES-256-GCM) wrapped by the KEK file; scrypt passwords
  db/index.ts             all/get/run/exec/tx/now over node:sqlite
  db/migrate.ts           numbered migrations + backup()
  schedule.ts             the scheduling engine (§18.5) — pure given a Cal, DB-backed loaders
  deps.ts                 predecessor candidates (grouped), scope validation, cycle detection
  jira/credential.ts      sealed PAT storage, status(), verification
  jira/compile.ts         the push compiler (§17.7): CompileRow → ordered JiraOp group + skips
  routes/data.ts          hydrate() (THE row contract, §18.4), boards, gantt, export, payloads,
                          resolve, required-fields, schedule PATCH
  routes/mutate.ts        rows/cells/labels/links/comments/deps/spawn/sheets/story mutations,
                          required-field enforcement at creation
  routes/admin.ts         session (scrypt), KPIs/labels/people/fields/calendars, required-fields
                          override, jira-connection, health/audit
  routes/git.ts           GitHub token lifecycle (write-only), repos, commit parsing, scheduler
  routes/setup.ts         first-run wizard API
  routes/demo.ts          demo seed/reset + setup/skip
  routes/mcp.ts           MCP streamable-HTTP endpoint (stateless) over src/mcp/tools.ts
  routes/static.ts        allowlist static serving, mtime ETags, ?v=__ASSETV__ stamping
src/mcp/
  tools.ts                shared tool registry (39) + JSON-RPC dispatcher; Jira-key resolution
  server.ts               stdio transport (newline-delimited JSON-RPC), CHIA_URL env
src/web/
  workspace.html/.css/.js the whole SPA — vanilla JS, no framework (§18.7)
  index.html/app.js       the setup wizard
tests/                    six suites + ui-smoke.sh (§18.9)
```

### 18.3 Data model as built (schema v10)

Core planning: `workbook` → `sheet` (one per EPIC; short_code, epic_issue_key,
calendar_id, comments_cleared_at) → `row` (level epic|feat|task|subtask,
parent_row_id, position REAL for fractional inserts, serial dense rank,
summary/description, issue_key, stage, status fields, committed 1/0/NULL,
committed_at, blocked, pinned, duration + duration_unit d|ed, schedule_mode
auto|manual, constraint_kind/date, computed_start/computed_end, bar_color,
spawned_from_row_id + spawn_template_id, sync_state, deleted_at soft delete).

Columns & values: `field_def` (key/label/kind/config JSON incl. inherit,
levels, position, hidden, required_on_create) + `cell` (row_id, field_id,
value JSON, dirty, rev). Labels: `label_catalog` + `row_label`. KPIs:
`kpi_option`. People: `app_user`.

Scheduling: `row_dependency` (succ/pred, dep_type FS|SS|FF|SF, lag, lag_unit,
cross_sheet, UNIQUE(succ,pred,type)), `calendar` (working_days JSON [1..7]),
`calendar_exception` (date, working — holidays AND working weekends).

Workflow: `commit_log`, `spawn_record` (UNIQUE(source_issue_id, template_id),
status done|inflight|skipped — ALL THREE silence the Done offer),
`comment` (author_display, jira_created_at, post_state), `exec_story`
(max 4 enforced in the route), `audit_log`.

Credentials: `service_credential` + `git_token` (cipher, nonce, dek_cipher,
fingerprint, expires_at) — sealed by crypto/envelope with the KEK at
`data/.kek` (0600). `session` for admin cookies. `app_setting` for runtime
config (demo_mode, default_component, required_fields override, …).

Jira plumbing (ready, mostly unused in demo): jira_* caches, outbox,
sync_log, issue_link, presence, board_view, gantt_view/baseline.

### 18.4 The hydrate contract

One function (`routes/data.ts hydrate()`) turns a row record into the object
EVERY consumer sees — grid, boards, gantt, exports, MCP. Rebuilders must keep
this single-sourced. It computes: values{} from cells (+ `inheritedFrom` for
component/sub-component walked up to the epic row), labels, predecessors
(with per-edge `driving` flag and implied dates), feat breadcrumb
(id/name/color via parent walk), overdue/overdueDays vs today, dueSoon/
dueInDays, lastComment/lastCommentAt, commentedSinceClear (vs the sheet's
comments_cleared_at), dirty/dirtyFields (cell.dirty), critical/slack, pinned,
spawned/spawnTemplate. Shape: docs/API.md §"GET /api/sheets/:id/rows".

### 18.5 Invariants catalog (each is test-pinned)

1.  Nesting law: EPIC→FEAT, FEAT→TASK|SUBTASK, TASK→SUBTASK, SUBTASK leaf —
    409 bad_nesting server-side; `allowedChildren` in bootstrap.
2.  Tri-state commit: committed/deferred/blank; ONLY committed reaches the
    kanban unless an explicit `commit=` filter overrides; `committed` label
    mirrors the flag; every change logged to commit_log.
3.  Close gate: Done needs one code link (gerrit|commit|pr) OR design link;
    409 close_gate with per-rule pass/fail; explicit override allowed.
4.  Spawn ledger: UNIQUE(source,template); done/inflight/skipped all
    suppress re-offering; spawned tickets are FS-linked to their source.
5.  Scheduling: inclusive working-day arithmetic (Mon+5d=Fri; 1d task starts
    and ends same day); implicit FS on predecessor END; multiple predecessors
    → max() wins and that edge is flagged `driving`; cycles refused BEFORE
    any write with the loop named; parent rollup skipped when the parent has
    its own duration; dep-type-aware backward pass for slack/critical;
    ancestors/descendants never offered or accepted as predecessors.
6.  Sentinel: in sheetIds/featIds, `-1` means EXPLICITLY NONE (empty result),
    distinct from "param absent = everything". UI "Uncheck all" sends it.
7.  Inheritance: component/sub-component blank on a row = the epic's value,
    marked inheritedFrom; clearing a cell (null) resumes inheritance;
    inherited values satisfy required-field checks.
8.  Required fields: per-type mapping `required` flags, admin runtime
    override REPLACES per level; creation refuses with 400 missing_required
    naming the gaps; values arrive via `fields{}` and store as dirty cells.
9.  Mapping/compiler: Chia never assumes a Jira field exists; every field
    routes through config/jira.mapping.ts (first match per type wins); one
    Chia change may be N ordered Jira calls sharing a group; skips carry
    reasons; transition is always the group's last call.
10. Comments: always authored as the service-token account; the standup
    tick (clear-status) never deletes anything.
11. Secrets: tokens write-only (fingerprint+expiry only), envelope-encrypted,
    redaction by registered value (never shape heuristics), no route at any
    privilege returns credential material.
12. Exports lose nothing: every column incl. admin-added, comments verbatim,
    tri-state as words, inherited values marked; per-tab exports reproduce
    the tab's exact filters; `save=1` writes into ~/Downloads server-side.
13. Readiness: demo mode is ready (200 {mode:"demo"}); 503 only when neither
    demo nor a configured Jira.

### 18.6 Security model

KEK file `data/.kek` (0600, backed up separately) wraps per-record DEKs
(AES-256-GCM, fresh DEK+nonce per seal). Admin passwords scrypt (N=2^15,
explicit maxmem). Log redaction: secrets register themselves on decryption
and are masked by exact value; Bearer/Basic header values and sensitive key
names always masked; deliberately NO base64-shape heuristics (they destroy
paths and issue keys). Admin session cookie is the only auth boundary;
deploy behind the network/reverse proxy (§12.1). MCP exposes no admin
mutations.

### 18.7 SPA architecture (src/web/workspace.js, ~2700 lines, no framework)

Single global state `S` (boot payload, view, sheetId, epicSel/featSel Sets
with the -1 sentinel, filters {labels,owners,kpis,commit} Sets, gantt
options, collapse flags). `go(view)` is the only router: saves filters,
clears the view, dispatches to one `view*()` function per tab (viewSheet,
viewKanban (+pinned), viewCommit, viewGantt, viewGit, viewAdmin). Everything
re-renders from the server on every transition — no client cache to
invalidate. Persistence: `chia.filters.v1` (labels/owners/kpis/epics/feats/
commit), `storyCollapsed`, `dashCollapsed`, rail state. Shared widgets:
topbar(), filterBar() (generic checkbox-dropdown maker over S.filters),
epicFilterButton/featFilterNode (sentinel semantics), popover(), toastUndo,
normalizeDialog (dismiss-left/primary-right), hover cards, cardFor().
CSS: tokens in workspace.css (feat-1..8, epic-1..6, --s-<stage>-bg/fg/br),
`[hidden]{display:none!important}`, boardhost/gantthost own their scrolling.
Assets: served with mtime ETags + `?v=<hash>` stamping — HTML is no-store.

### 18.8 Deployment

`install.sh --port N` end to end: preflight (named port holder check),
`npm ci`, KEK generation, interactive Jira (URL/project/email/PAT/component)
and GitHub (username+token; after first install 409 → admin rotation using
$ADMIN_PASSWORD), optional demo seed, launchd user agent
`com.jirasheets.app` (RunAtLoad+KeepAlive, ABSOLUTE npm path — launchd has a
bare PATH; respawn throttle ≈40s), health gate, prints nginx/Caddy snippets
with SSE buffering off. Data survives reboots in `data/` (DB WAL + .kek).
Restart = `pkill -f 'src/server/index.ts'` then poll /healthz (throttle!).

### 18.9 Verification recipe

`npm test` (118 across seven suites: unit.schedule, unit.security, mapping,
api, api2, mcp, live) + `npm run test:ui` (REAL headless-Chrome render asserting
brand/tabs/board/dashboard/no-error-bar). Each API suite boots a throwaway
server on a derived port with a temp JIRASHEETS_DATA_DIR — never the live
instance. Release habit: run the loop script (20–50 iterations) before
pushing; keep `git diff --cached` free of .env/.kek/.db (the standing
pre-commit grep). A rebuild is DONE when all six suites pass unmodified —
they encode the contracts, not the implementation.

### 18.10 Capacity — measured, not assumed (December 2026)

The 5000-user claim is backed by `npm run load` (tests/load.mjs, zero-dep
harness: boots a throwaway instance, seeds ~127 rows across 7 epics, then
drives the hot endpoints — board, rows, gantt, bootstrap — plus a 95/5
read/write mix over keep-alive connections).

Measured on one Apple M4 core, single process, after the batch-hydration
work:

| scenario | conns | req/s | p50 | p95 | errors |
|---|---|---|---|---|---|
| reads | 50 | ~1,070 | 45 ms | 49 ms | 0 |
| mixed 95r/5w | 50 | ~1,100 | 44 ms | 57 ms | 0 |
| reads/mixed | 200–500 | ~1,050–1,220 | 80–310 ms | — | connection-storm SYN drops only (macOS somaxconn=128; absorbed by Linux defaults or any reverse proxy) |

Capacity model: 5000 registered users, 10% concurrently active, one view
refresh every 10 s → ~50 req/s sustained. Measured floor ≈ 1,050 req/s →
**~21× headroom**; even an aggressive 100%-active/30 s-refresh model
(~170 req/s) leaves 6×. Writes are human-paced (dozens/s at most) — far
under the single-writer WAL ceiling.

What made it fast — and what a rebuilder must keep:
- **Batch hydration** (`withHydrateCtx` in routes/data.ts): request handlers
  prefetch the workbook's rows/cells/labels/deps/comment aggregates in
  EIGHT set queries and hydrate() reads from maps; per-row it was ~12
  queries × N rows and measured 10× slower (104 req/s). The per-row
  fallback path stays for single-row callers, and the suite pins that both
  paths agree.
- **Prepared-statement cache** (db/index.ts): the app issues a finite set of
  distinct SQL strings; caching the prepared handles halves small-query
  overhead.
- **listen backlog 1024** (index.ts): absorbs first-contact connection
  bursts; the OS clamps to its own somaxconn.

Past ~5× these numbers: run several processes behind nginx with sticky
routing per workbook, or take the §12.2 Postgres swap. Neither is needed
for 5000 users.

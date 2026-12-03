-- JiraSheets initial schema — SPEC §4.1
-- ============================================================================

-- the Jira instance (one per deployment) -------------------------------------
CREATE TABLE jira_server (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  base_url      TEXT NOT NULL,
  jira_version  TEXT,
  verified_at   INTEGER
);

-- THE service credential: one row, admin-supplied, envelope-encrypted (§6.1) -
CREATE TABLE service_credential (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  auth_kind         TEXT NOT NULL DEFAULT 'pat',
  token_cipher      BLOB NOT NULL,
  token_nonce       BLOB NOT NULL,
  dek_cipher        BLOB NOT NULL,
  token_fingerprint TEXT,
  basic_username    TEXT,
  jira_name         TEXT,
  jira_display_name TEXT,
  expires_at        INTEGER,
  rotated_at        INTEGER,
  rotated_by        INTEGER,
  verified_at       INTEGER,
  last_error        TEXT
);

CREATE TABLE credential_rotation (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id   INTEGER,
  old_fingerprint TEXT,
  new_fingerprint TEXT,
  jira_name       TEXT,
  note            TEXT,
  at              INTEGER NOT NULL
);

-- admin passphrase + instance settings ---------------------------------------
CREATE TABLE app_setting (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- app users: identity is app-local, MAPPED to a Jira username (§6.1) ---------
CREATE TABLE app_user (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  username          TEXT NOT NULL UNIQUE,
  email             TEXT UNIQUE,
  password_hash     TEXT,          -- v1 leaves these NULL; M15 makes them live
  password_set_at   INTEGER,
  must_change_pw    INTEGER NOT NULL DEFAULT 0,
  sso_subject       TEXT UNIQUE,
  jira_name         TEXT,          -- MAPPING only, never credentials
  display_name      TEXT,
  avatar_url        TEXT,
  app_role          TEXT NOT NULL DEFAULT 'member',
  color_idx         INTEGER,
  active            INTEGER NOT NULL DEFAULT 1,
  invited_by        INTEGER REFERENCES app_user(id),
  invite_token_hash TEXT,
  invite_expires_at INTEGER,
  failed_logins     INTEGER NOT NULL DEFAULT 0,
  locked_until      INTEGER,
  created_at        INTEGER NOT NULL,
  last_seen_at      INTEGER
);
CREATE INDEX app_user_jira ON app_user(jira_name);

-- v1: identity cookie (no password). M15: authenticated sessions. Same shape.
CREATE TABLE session (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER REFERENCES app_user(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL DEFAULT 'identity',  -- identity | authenticated | admin
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  user_agent   TEXT,
  ip           TEXT,
  revoked_at   INTEGER
);
CREATE INDEX session_user ON session(user_id, expires_at);

CREATE TABLE audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER REFERENCES app_user(id),
  action        TEXT NOT NULL,
  object_type   TEXT,
  object_id     TEXT,
  before        TEXT,
  after         TEXT,
  at            INTEGER NOT NULL
);
CREATE INDEX audit_actor  ON audit_log(actor_user_id, at DESC);
CREATE INDEX audit_object ON audit_log(object_type, object_id, at DESC);

-- working calendar (§7.8) ----------------------------------------------------
CREATE TABLE calendar (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  workbook_id   INTEGER,
  working_days  TEXT NOT NULL DEFAULT '[1,2,3,4,5]',  -- weekends off by default
  hours_per_day REAL NOT NULL DEFAULT 8,
  is_default    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE calendar_exception (
  calendar_id INTEGER NOT NULL REFERENCES calendar(id) ON DELETE CASCADE,
  date        TEXT NOT NULL,
  working     INTEGER NOT NULL,   -- 0 = holiday, 1 = working weekend
  label       TEXT,
  PRIMARY KEY (calendar_id, date)
) WITHOUT ROWID;

-- admin-curated catalogs (§8.8) ---------------------------------------------
CREATE TABLE kpi_option (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  key            TEXT NOT NULL UNIQUE,
  label          TEXT NOT NULL,
  description    TEXT,
  color          TEXT NOT NULL,
  position       INTEGER NOT NULL,
  workbook_id    INTEGER,
  jira_option_id TEXT,
  active         INTEGER NOT NULL DEFAULT 1,
  archived_at    INTEGER,
  created_by     INTEGER REFERENCES app_user(id),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

CREATE TABLE label_catalog (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL UNIQUE,
  description      TEXT,
  color            TEXT NOT NULL,
  category         TEXT,
  position         INTEGER NOT NULL,
  workbook_id      INTEGER,
  is_system        INTEGER NOT NULL DEFAULT 0,
  usage_count      INTEGER NOT NULL DEFAULT 0,
  usage_counted_at INTEGER,
  active           INTEGER NOT NULL DEFAULT 1,
  archived_at      INTEGER,
  created_by       INTEGER REFERENCES app_user(id),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

-- workbooks ------------------------------------------------------------------
CREATE TABLE workbook (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  name                  TEXT NOT NULL,
  jira_project_key      TEXT NOT NULL,
  jira_project_id       TEXT,
  jira_board_id         INTEGER,
  default_sprint_id     INTEGER,
  hierarchy_map         TEXT NOT NULL DEFAULT '{}',
  sync_identity_user_id INTEGER REFERENCES app_user(id),
  pipeline              TEXT NOT NULL DEFAULT '{}',
  done_gate             TEXT NOT NULL DEFAULT '{}',
  commit_config         TEXT NOT NULL DEFAULT '{}',
  spawn_rules           TEXT NOT NULL DEFAULT '{}',
  position              INTEGER NOT NULL DEFAULT 0,
  archived_at           INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);

CREATE TABLE workbook_member (
  workbook_id INTEGER NOT NULL REFERENCES workbook(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,
  added_by    INTEGER REFERENCES app_user(id),
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (workbook_id, user_id)
) WITHOUT ROWID;

-- sheets (= epics) -----------------------------------------------------------
CREATE TABLE sheet (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  workbook_id    INTEGER NOT NULL REFERENCES workbook(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  short_code     TEXT,            -- §5.7 cross-sheet predecessor refs: UA!12
  epic_issue_key TEXT,
  epic_issue_id  TEXT,
  color          TEXT,
  position       INTEGER NOT NULL,
  calendar_id    INTEGER REFERENCES calendar(id),
  view_state     TEXT NOT NULL DEFAULT '{}',
  archived_at    INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE UNIQUE INDEX sheet_epic_uq ON sheet(workbook_id, epic_issue_key)
  WHERE epic_issue_key IS NOT NULL;
CREATE UNIQUE INDEX sheet_code_uq ON sheet(workbook_id, short_code)
  WHERE short_code IS NOT NULL;

-- column definitions (§5) ----------------------------------------------------
CREATE TABLE field_def (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  workbook_id        INTEGER NOT NULL REFERENCES workbook(id) ON DELETE CASCADE,
  key                TEXT NOT NULL,
  label              TEXT NOT NULL,
  kind               TEXT NOT NULL,
  config             TEXT NOT NULL DEFAULT '{}',
  jira_field_id      TEXT,       -- NULL = local-only
  jira_schema        TEXT,
  scope              TEXT NOT NULL DEFAULT 'global',
  levels             TEXT NOT NULL DEFAULT '["feat","task","subtask"]',
  sheet_id           INTEGER REFERENCES sheet(id) ON DELETE CASCADE,
  required_on_create TEXT NOT NULL DEFAULT '[]',
  position           INTEGER NOT NULL,
  width              INTEGER DEFAULT 160,
  hidden             INTEGER NOT NULL DEFAULT 0,
  frozen             INTEGER NOT NULL DEFAULT 0,
  UNIQUE (workbook_id, key)
);

-- rows -----------------------------------------------------------------------
CREATE TABLE row (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id            INTEGER NOT NULL REFERENCES sheet(id) ON DELETE CASCADE,
  level               TEXT NOT NULL,          -- feat | task | subtask
  parent_row_id       INTEGER REFERENCES row(id) ON DELETE CASCADE,
  position            REAL NOT NULL,
  serial              INTEGER,                -- §5.7 display number; deps never use it
  summary             TEXT NOT NULL DEFAULT '',
  description         TEXT,
  issue_key           TEXT,
  issue_id            TEXT,
  issue_type_id       TEXT,
  status_id           TEXT,
  status_name         TEXT,
  status_category     TEXT,
  stage               TEXT,
  blocked             INTEGER NOT NULL DEFAULT 0,
  jira_rank           TEXT,
  sprint_id           INTEGER,
  -- scheduling (§5.7, §7.8)
  schedule_mode       TEXT NOT NULL DEFAULT 'auto',
  duration            REAL,
  duration_unit       TEXT NOT NULL DEFAULT 'd',
  constraint_kind     TEXT NOT NULL DEFAULT 'asap',
  constraint_date     TEXT,
  computed_start      TEXT,
  computed_end        TEXT,
  is_milestone        INTEGER NOT NULL DEFAULT 0,
  total_slack         REAL,
  on_critical_path    INTEGER NOT NULL DEFAULT 0,
  schedule_error      TEXT,
  schedule_rev        INTEGER NOT NULL DEFAULT 0,
  -- commit, TRI-STATE: NULL blank | 0 deferred | 1 committed (§7.5)
  committed           INTEGER,
  committed_at        INTEGER,
  commit_sprint_id    INTEGER,
  -- spawn (§7.6)
  spawned_from_row_id INTEGER REFERENCES row(id) ON DELETE SET NULL,
  spawn_template_id   TEXT,
  spawn_state         TEXT,
  bar_color           TEXT,                   -- §8.5 per-FEAT Gantt colour
  created_by          INTEGER REFERENCES app_user(id),
  updated_by          INTEGER REFERENCES app_user(id),
  locked_by           INTEGER REFERENCES app_user(id),
  locked_at           INTEGER,
  remote_updated_at   INTEGER,
  local_rev           INTEGER NOT NULL DEFAULT 1,
  sync_state          TEXT NOT NULL DEFAULT 'local',
  sync_error          TEXT,
  deleted_at          INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX row_sheet_pos  ON row(sheet_id, position);
CREATE INDEX row_key        ON row(issue_key);
CREATE INDEX row_parent     ON row(parent_row_id);
CREATE INDEX row_committed  ON row(sheet_id, committed, stage);
CREATE INDEX row_spawn      ON row(spawned_from_row_id);
CREATE UNIQUE INDEX row_serial ON row(sheet_id, serial) WHERE deleted_at IS NULL;

-- cells ----------------------------------------------------------------------
CREATE TABLE cell (
  row_id       INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  field_id     INTEGER NOT NULL REFERENCES field_def(id) ON DELETE CASCADE,
  value        TEXT,
  remote_value TEXT,
  dirty        INTEGER NOT NULL DEFAULT 0,
  rev          INTEGER NOT NULL DEFAULT 1,
  updated_by   INTEGER REFERENCES app_user(id),
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (row_id, field_id)
) WITHOUT ROWID;

CREATE TABLE row_label (
  row_id     INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  pending_op TEXT,
  PRIMARY KEY (row_id, name)
) WITHOUT ROWID;

-- scheduling predecessors (§5.7) — stored by ROW ID, never by serial ---------
CREATE TABLE row_dependency (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  succ_row_id    INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  pred_row_id    INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  dep_type       TEXT NOT NULL DEFAULT 'FS',   -- FS | SS | FF | SF
  lag            REAL NOT NULL DEFAULT 0,
  lag_unit       TEXT NOT NULL DEFAULT 'd',
  cross_sheet    INTEGER NOT NULL DEFAULT 0,
  cross_workbook INTEGER NOT NULL DEFAULT 0,
  jira_link_id   TEXT,
  mirror_state   TEXT,
  created_by     INTEGER REFERENCES app_user(id),
  created_at     INTEGER NOT NULL,
  UNIQUE (succ_row_id, pred_row_id, dep_type)
);
CREATE INDEX dep_succ ON row_dependency(succ_row_id);
CREATE INDEX dep_pred ON row_dependency(pred_row_id);

-- comments (§7.3) ------------------------------------------------------------
CREATE TABLE comment (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  row_id          INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  jira_comment_id TEXT UNIQUE,
  author_name     TEXT,
  author_display  TEXT,
  body            TEXT NOT NULL,   -- Jira wiki markup
  body_rendered   TEXT,
  jira_created_at INTEGER,
  jira_updated_at INTEGER,
  post_state      TEXT NOT NULL DEFAULT 'synced',
  post_error      TEXT,
  actor_user_id   INTEGER REFERENCES app_user(id),
  created_at      INTEGER NOT NULL
);
CREATE INDEX comment_row ON comment(row_id, jira_created_at DESC);

-- Jira issue links: mirrored deps + spawn links (§7.6, §7.8) -----------------
CREATE TABLE issue_link (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  jira_link_id     TEXT UNIQUE,
  link_type        TEXT NOT NULL,
  inward_issue_id  TEXT NOT NULL,
  outward_issue_id TEXT NOT NULL,
  inward_row_id    INTEGER REFERENCES row(id) ON DELETE SET NULL,
  outward_row_id   INTEGER REFERENCES row(id) ON DELETE SET NULL,
  is_dependency    INTEGER NOT NULL DEFAULT 0,
  pending_op       TEXT,
  fetched_at       INTEGER,
  UNIQUE (link_type, inward_issue_id, outward_issue_id)
);
CREATE INDEX issue_link_rows ON issue_link(outward_row_id, inward_row_id);

-- auto-spawn ledger (§7.6) — the duplicate guard -----------------------------
CREATE TABLE spawn_record (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  source_row_id     INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  source_issue_id   TEXT NOT NULL,
  template_id       TEXT NOT NULL,
  created_row_id    INTEGER REFERENCES row(id) ON DELETE SET NULL,
  created_issue_key TEXT,
  status            TEXT NOT NULL,
  skip_reason       TEXT,
  error             TEXT,
  trigger_source    TEXT NOT NULL,
  actor_user_id     INTEGER REFERENCES app_user(id),
  created_at        INTEGER NOT NULL,
  UNIQUE (source_issue_id, template_id)
);

-- commit ledger (§7.5) -------------------------------------------------------
CREATE TABLE commit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  row_id        INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  op            TEXT NOT NULL,   -- commit | defer | clear
  actor_user_id INTEGER REFERENCES app_user(id),
  sprint_id     INTEGER,
  stage_at      TEXT,
  reason        TEXT,
  at            INTEGER NOT NULL
);
CREATE INDEX commit_log_row ON commit_log(row_id, at DESC);

-- write queue (§10.3) --------------------------------------------------------
CREATE TABLE outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  row_id          INTEGER REFERENCES row(id) ON DELETE CASCADE,
  sheet_id        INTEGER REFERENCES sheet(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  payload         TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  actor_user_id   INTEGER REFERENCES app_user(id),
  depends_on      INTEGER REFERENCES outbox(id),
  status          TEXT NOT NULL DEFAULT 'pending',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX outbox_ready ON outbox(status, next_attempt_at);

-- views (§8.3, §8.4, §8.5) ---------------------------------------------------
CREATE TABLE board_view (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workbook_id   INTEGER NOT NULL REFERENCES workbook(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  owner_user_id INTEGER REFERENCES app_user(id),
  shared        INTEGER NOT NULL DEFAULT 0,
  filters       TEXT NOT NULL DEFAULT '{}',
  group_by      TEXT NOT NULL DEFAULT 'stage',
  swimlane_by   TEXT,
  position      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE gantt_baseline (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id INTEGER NOT NULL REFERENCES sheet(id) ON DELETE CASCADE,
  name     TEXT NOT NULL,
  taken_by INTEGER REFERENCES app_user(id),
  taken_at INTEGER NOT NULL
);
CREATE TABLE gantt_baseline_item (
  baseline_id INTEGER NOT NULL REFERENCES gantt_baseline(id) ON DELETE CASCADE,
  row_id      INTEGER NOT NULL REFERENCES row(id) ON DELETE CASCADE,
  issue_key   TEXT,
  start_date  TEXT,
  end_date    TEXT,
  stage       TEXT,
  PRIMARY KEY (baseline_id, row_id)
) WITHOUT ROWID;

CREATE TABLE gantt_view (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  scope         TEXT NOT NULL,   -- sheet | workbook | global
  sheet_id      INTEGER REFERENCES sheet(id) ON DELETE CASCADE,
  workbook_ids  TEXT,
  selection     TEXT NOT NULL DEFAULT '{}',
  group_by      TEXT NOT NULL DEFAULT 'feat',
  color_by      TEXT NOT NULL DEFAULT 'feat',
  zoom          TEXT NOT NULL DEFAULT 'week',
  show          TEXT NOT NULL DEFAULT '{}',
  baseline_id   INTEGER REFERENCES gantt_baseline(id) ON DELETE SET NULL,
  owner_user_id INTEGER REFERENCES app_user(id),
  shared        INTEGER NOT NULL DEFAULT 0,
  position      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE presence (
  user_id      INTEGER PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  workbook_id  INTEGER REFERENCES workbook(id) ON DELETE CASCADE,
  sheet_id     INTEGER REFERENCES sheet(id) ON DELETE CASCADE,
  view         TEXT,
  row_id       INTEGER,
  field_id     INTEGER,
  editing      INTEGER NOT NULL DEFAULT 0,
  heartbeat_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Jira metadata caches (TTL-refreshed; safe to drop) -------------------------
CREATE TABLE jira_field_cache      (field_id TEXT PRIMARY KEY, name TEXT, custom INTEGER, schema TEXT, fetched_at INTEGER);
CREATE TABLE jira_createmeta_cache (project_key TEXT, issuetype_id TEXT, meta TEXT, fetched_at INTEGER, PRIMARY KEY (project_key, issuetype_id));
CREATE TABLE jira_transition_cache (issue_key TEXT PRIMARY KEY, transitions TEXT, fetched_at INTEGER);
CREATE TABLE jira_user_cache       (name TEXT PRIMARY KEY, display_name TEXT, email TEXT, avatar_url TEXT, active INTEGER, fetched_at INTEGER);
CREATE TABLE jira_sprint_cache     (id INTEGER PRIMARY KEY, board_id INTEGER, name TEXT, state TEXT, start_date INTEGER, end_date INTEGER, fetched_at INTEGER);
CREATE TABLE jira_status_cache     (id TEXT PRIMARY KEY, name TEXT, category TEXT, fetched_at INTEGER);

CREATE TABLE sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT, target TEXT, direction TEXT,
  http_method TEXT, http_path TEXT, http_status INTEGER,
  started_at INTEGER, finished_at INTEGER, outcome TEXT, error TEXT
);

-- seeds ----------------------------------------------------------------------
INSERT INTO calendar (name, working_days, is_default) VALUES ('Default (Mon–Fri)', '[1,2,3,4,5]', 1);

INSERT INTO label_catalog (name, description, color, position, is_system, created_at, updated_at) VALUES
  ('committed',  'Marks work committed for the current cycle (§7.5)', 'green',  0, 1, 0, 0),
  ('testing',    'Auto-applied to spawned Testing tickets (§7.6)',    'blue',   1, 1, 0, 0),
  ('automation', 'Auto-applied to spawned Automation tickets (§7.6)', 'purple', 2, 1, 0, 0),
  ('spawned',    'Auto-created follow-up (§7.6)',                     'grey',   3, 1, 0, 0);

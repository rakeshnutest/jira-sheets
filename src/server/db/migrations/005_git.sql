-- 005: Git dashboard — repos parsed for commits that reference issue keys.
--
-- One GitHub token (envelope-encrypted like the Jira PAT, never readable
-- back). Repos are parsed on demand or on a schedule; commits whose messages
-- mention an issue key are linked to the matching rows, which also feeds the
-- close gate's evidence links.

CREATE TABLE git_token (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  token_cipher      BLOB NOT NULL,
  token_nonce       BLOB NOT NULL,
  dek_cipher        BLOB NOT NULL,
  token_fingerprint TEXT,
  gh_login          TEXT,              -- whose token, from /user
  verified_at       INTEGER,
  last_error        TEXT
);

CREATE TABLE git_repo (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  owner           TEXT NOT NULL,
  name            TEXT NOT NULL,
  default_branch  TEXT,
  -- parsing
  parse_interval_min INTEGER,          -- NULL = on demand only
  next_parse_at   INTEGER,
  last_parsed_at  INTEGER,
  last_sha        TEXT,                -- stop point for incremental parses
  last_status     TEXT,                -- ok | error
  last_error      TEXT,
  commit_count    INTEGER NOT NULL DEFAULT 0,
  matched_count   INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  UNIQUE (owner, name)
);

CREATE TABLE git_commit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id     INTEGER NOT NULL REFERENCES git_repo(id) ON DELETE CASCADE,
  sha         TEXT NOT NULL,
  message     TEXT NOT NULL,           -- first line only; the subject is the signal
  author      TEXT,
  committed_at INTEGER,
  url         TEXT,
  issue_keys  TEXT NOT NULL DEFAULT '[]',  -- JSON array of matched keys
  UNIQUE (repo_id, sha)
);
CREATE INDEX git_commit_repo ON git_commit(repo_id, committed_at DESC);

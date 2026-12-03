-- 002: give every sheet a real EPIC row.
--
-- The epic was previously implicit (sheet.epic_issue_key), which meant it could
-- not carry a predecessor, a duration, or a Gantt bar of its own. Making it a
-- row makes the hierarchy uniform — EPIC → FEAT → TASK → SUBTASK — so all four
-- levels schedule and depend by the same rules (§5.7).

INSERT INTO row (
  sheet_id, level, parent_row_id, position, summary, issue_key,
  stage, status_name, status_category, schedule_mode, duration_unit,
  constraint_kind, committed, sync_state, created_at, updated_at
)
SELECT
  s.id, 'epic', NULL,
  COALESCE((SELECT MIN(r2.position) FROM row r2 WHERE r2.sheet_id = s.id), 1) - 1,
  s.name, s.epic_issue_key,
  'to_start', 'to start', 'new', 'auto', 'd',
  'asap', NULL,
  CASE WHEN s.epic_issue_key IS NULL THEN 'local' ELSE 'synced' END,
  CAST(strftime('%s','now') AS INTEGER) * 1000,
  CAST(strftime('%s','now') AS INTEGER) * 1000
FROM sheet s
WHERE NOT EXISTS (SELECT 1 FROM row r WHERE r.sheet_id = s.id AND r.level = 'epic');

-- Top-level FEATs now hang off their epic.
UPDATE row
   SET parent_row_id = (SELECT e.id FROM row e WHERE e.sheet_id = row.sheet_id AND e.level = 'epic')
 WHERE level = 'feat' AND parent_row_id IS NULL;

-- Renumber serials as a dense rank over position. Cleared first because the
-- UNIQUE(sheet_id, serial) index would reject the transient collisions
-- (SQLite treats NULLs as distinct, so the gap is legal mid-transaction).
UPDATE row SET serial = NULL;

WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY sheet_id ORDER BY position, id) AS rn
    FROM row
   WHERE deleted_at IS NULL
)
UPDATE row
   SET serial = (SELECT rn FROM ranked WHERE ranked.id = row.id)
 WHERE id IN (SELECT id FROM ranked);

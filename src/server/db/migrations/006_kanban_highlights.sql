-- 006: Kanban "Top items" strip.
--
-- Up to four rows pinned above the board, each carrying a custom sentence —
-- the "what matters right now" line a standup opens with. The cap is part of
-- the design: a top-items list that grows stops being one.
CREATE TABLE kanban_highlight (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  row_id     INTEGER NOT NULL UNIQUE REFERENCES row(id) ON DELETE CASCADE,
  note       TEXT,                -- the custom sentence shown on the strip
  position   INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

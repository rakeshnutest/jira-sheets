-- 008: the Kanban "Top items" becomes an executive story — up to four lines
-- written by hand, not pinned rows. The pin table goes; prose replaces it.
DROP TABLE IF EXISTS kanban_highlight;
CREATE TABLE exec_story (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  text       TEXT NOT NULL,
  position   INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- 009: per-card pin. A pinned card floats to the top of its Kanban column —
-- per card and unlimited, unlike the four-line executive story above the board.
ALTER TABLE row ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;

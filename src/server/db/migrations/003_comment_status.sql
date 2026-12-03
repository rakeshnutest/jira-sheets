-- 003: standup comment status.
--
-- Resetting the status is NOT deleting comments. Before a standup you clear the
-- markers; during it, each comment makes its row show as updated. The comments
-- themselves are untouched, so clearing is safe to do every day.
ALTER TABLE sheet ADD COLUMN comments_cleared_at INTEGER;
ALTER TABLE sheet ADD COLUMN comments_cleared_by INTEGER REFERENCES app_user(id);

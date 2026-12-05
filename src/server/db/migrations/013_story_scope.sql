-- Top items follow the board filter. Each scope (epic, FEAT, label, owner,
-- commit) keeps its own four lines. Existing lines stay on the unfiltered board.
ALTER TABLE exec_story ADD COLUMN scope TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS exec_story_scope ON exec_story(scope, position);

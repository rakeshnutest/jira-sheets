-- 011: remember whether a parsed Git object is a merge / merged PR.
-- Existing rows stay is_merge=0; the commits API still also treats
-- subjects starting with "Merge" as merges.

ALTER TABLE git_commit ADD COLUMN is_merge INTEGER NOT NULL DEFAULT 0;
ALTER TABLE git_commit ADD COLUMN kind TEXT NOT NULL DEFAULT 'commit';

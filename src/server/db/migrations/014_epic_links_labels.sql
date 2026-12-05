-- 014: Epic and FEAT both carry links and labels. The mapping posts an epic
-- design link as a PRD comment and every other link as its own comment,
-- and labels replace the Jira labels field, including removals.
UPDATE field_def SET levels='["epic","feat","task","subtask"]' WHERE key IN ('links','labels');

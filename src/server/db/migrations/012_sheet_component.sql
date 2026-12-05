-- 012: a sheet is a Jira component. Epics are rows under that sheet.
-- Existing epic-sheets keep component_id NULL and behave as before.

ALTER TABLE sheet ADD COLUMN component_id TEXT;
ALTER TABLE sheet ADD COLUMN component_name TEXT;

CREATE UNIQUE INDEX sheet_component_uq ON sheet(workbook_id, component_id)
  WHERE component_id IS NOT NULL;

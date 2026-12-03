-- 004: Component and Sub-component columns.
--
-- Marked inheritable in their config: a row with no value of its own takes the
-- nearest ancestor's, so setting it once on the EPIC covers everything beneath
-- it, and a FEAT or TASK can still override for its own subtree.
INSERT INTO field_def (workbook_id, key, label, kind, config, scope, levels, position, width, hidden)
SELECT w.id, 'component', 'Component', 'select',
       json_object('inherit', json('true'), 'options', json('[]')),
       'global', '["epic","feat","task","subtask"]',
       (SELECT COALESCE(MAX(position), -1) + 1 FROM field_def f WHERE f.workbook_id = w.id),
       130, 0
  FROM workbook w
 WHERE NOT EXISTS (SELECT 1 FROM field_def f WHERE f.workbook_id = w.id AND f.key = 'component');

INSERT INTO field_def (workbook_id, key, label, kind, config, scope, levels, position, width, hidden)
SELECT w.id, 'subcomponent', 'Sub-component', 'select',
       json_object('inherit', json('true'), 'options', json('[]')),
       'global', '["epic","feat","task","subtask"]',
       (SELECT COALESCE(MAX(position), -1) + 1 FROM field_def f WHERE f.workbook_id = w.id),
       140, 0
  FROM workbook w
 WHERE NOT EXISTS (SELECT 1 FROM field_def f WHERE f.workbook_id = w.id AND f.key = 'subcomponent');

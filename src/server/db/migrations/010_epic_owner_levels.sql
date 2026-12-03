-- 010: Owner and Co-owner apply at EPIC level too — the epic header edits
-- them, and rows beneath can still override per §5.7.
UPDATE field_def SET levels='["epic","feat","task","subtask"]' WHERE key='owner';
UPDATE field_def SET levels='["epic","feat","task"]'           WHERE key='co_owner';

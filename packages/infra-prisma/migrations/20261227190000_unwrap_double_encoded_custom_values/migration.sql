-- Releases before 2026-04 stored a player's custom values JSON-encoded twice: a JSON string holding the
-- object. Unwrap those rows once; readers accept both forms, so old and new releases stay compatible.
UPDATE `gm_server_stat`
SET `custom_values` = JSON_UNQUOTE(`custom_values`)
WHERE JSON_VALID(`custom_values`)
  AND JSON_TYPE(`custom_values`) = 'STRING'
  AND JSON_VALID(JSON_UNQUOTE(`custom_values`))
  AND JSON_TYPE(JSON_UNQUOTE(`custom_values`)) = 'OBJECT';

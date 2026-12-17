-- Restrict this migration to the hashed keys owned by OperatorAppearanceService.
UPDATE "BotSetting"
SET "valueJson" = "valueJson" - 'skin'
WHERE "key" ~ '^operator-console[.]appearance[.]v1[.][0-9a-f]{64}[.](phone|desktop)$'
  AND jsonb_typeof("valueJson") = 'object'
  AND "valueJson" ? 'skin';

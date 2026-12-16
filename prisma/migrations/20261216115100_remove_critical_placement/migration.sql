-- Only rewrite policies that contained the retired field. Keep unrelated preferences.
UPDATE "BotSetting" AS s
SET "valueJson" = jsonb_set(jsonb_set(s."valueJson", '{accounts}', COALESCE((
  SELECT jsonb_object_agg(k, v - 'critical')
  FROM jsonb_each(s."valueJson"->'accounts') AS account(k, v)
  WHERE v - 'critical' <> '{}'::jsonb OR NOT (v ? 'critical')
), '{}'::jsonb)), '{revision}', to_jsonb(COALESCE((s."valueJson"->>'revision')::int, 0) + 1)),
"updatedAt" = CURRENT_TIMESTAMP
WHERE key = 'primaryDevice.placement.v1' AND jsonb_path_exists("valueJson", '$.accounts.*.critical');

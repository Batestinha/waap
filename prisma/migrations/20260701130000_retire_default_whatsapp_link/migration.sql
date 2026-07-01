-- Retire the implicit docker-local WhatsApp link.
--
-- The platform root .env is now operator-console configuration only. Linked
-- WhatsApp accounts own their RuntimeBinding rows and named .env.<bot> files.

DO $$
DECLARE
  legacy_count integer;
  legacy record;
  base_profile_id text;
  next_profile_id text;
  profile_display_name text;
  suffix integer;
BEGIN
  SELECT count(*) INTO legacy_count
  FROM "RuntimeBinding" AS rb
  WHERE rb."botProfileId" = 'docker-local'
    AND rb."whatsAppSessionId" <> 'docker-local';

  IF legacy_count = 1 AND EXISTS (SELECT 1 FROM "BotProfile" WHERE "id" = 'docker-local') THEN
    SELECT
      rb."id" AS binding_id,
      rb."whatsAppSessionId" AS session_id,
      ws."displayName" AS session_display_name,
      ws."wid" AS session_wid
    INTO legacy
    FROM "RuntimeBinding" AS rb
    LEFT JOIN "WhatsAppSession" AS ws ON ws."id" = rb."whatsAppSessionId"
    WHERE rb."botProfileId" = 'docker-local'
      AND rb."whatsAppSessionId" <> 'docker-local'
    ORDER BY rb."createdAt" ASC, rb."id" ASC
    LIMIT 1;

    base_profile_id := lower(regexp_replace('profile-' || legacy.session_id, '[^A-Za-z0-9_.-]+', '-', 'g'));
    base_profile_id := btrim(base_profile_id, '-');
    IF base_profile_id = '' OR base_profile_id = 'profile' THEN
      base_profile_id := lower(regexp_replace('profile-' || legacy.binding_id, '[^A-Za-z0-9_.-]+', '-', 'g'));
      base_profile_id := btrim(base_profile_id, '-');
    END IF;

    next_profile_id := base_profile_id;
    suffix := 2;
    WHILE EXISTS (SELECT 1 FROM "BotProfile" WHERE "id" = next_profile_id AND "id" <> 'docker-local') LOOP
      next_profile_id := base_profile_id || '-' || suffix::text;
      suffix := suffix + 1;
    END LOOP;

    profile_display_name := coalesce(nullif(btrim(legacy.session_display_name), ''), legacy.session_wid, legacy.session_id, legacy.binding_id) || ' Profile';

    UPDATE "BotProfile"
    SET
      "id" = next_profile_id,
      "displayName" = CASE
        WHEN "displayName" IS NULL OR lower("displayName") IN ('docker-local', 'docker local', 'default') THEN profile_display_name
        ELSE "displayName"
      END
    WHERE "id" = 'docker-local';

    UPDATE "RuntimeBinding"
    SET
      "botProfileId" = next_profile_id,
      "displayName" = coalesce("displayName", nullif(btrim(legacy.session_display_name), ''), legacy.session_wid, legacy.session_id)
    WHERE "id" = legacy.binding_id;
  ELSE
    FOR legacy IN
      SELECT
        rb."id" AS binding_id,
        rb."whatsAppSessionId" AS session_id,
        ws."displayName" AS session_display_name,
        ws."wid" AS session_wid
      FROM "RuntimeBinding" AS rb
      LEFT JOIN "WhatsAppSession" AS ws ON ws."id" = rb."whatsAppSessionId"
      WHERE rb."botProfileId" = 'docker-local'
        AND rb."whatsAppSessionId" <> 'docker-local'
      ORDER BY rb."createdAt" ASC, rb."id" ASC
    LOOP
      base_profile_id := lower(regexp_replace('profile-' || legacy.session_id, '[^A-Za-z0-9_.-]+', '-', 'g'));
      base_profile_id := btrim(base_profile_id, '-');
      IF base_profile_id = '' OR base_profile_id = 'profile' THEN
        base_profile_id := lower(regexp_replace('profile-' || legacy.binding_id, '[^A-Za-z0-9_.-]+', '-', 'g'));
        base_profile_id := btrim(base_profile_id, '-');
      END IF;

      next_profile_id := base_profile_id;
      suffix := 2;
      WHILE EXISTS (SELECT 1 FROM "BotProfile" WHERE "id" = next_profile_id) LOOP
        next_profile_id := base_profile_id || '-' || suffix::text;
        suffix := suffix + 1;
      END LOOP;

      profile_display_name := coalesce(nullif(btrim(legacy.session_display_name), ''), legacy.session_wid, legacy.session_id, legacy.binding_id) || ' Profile';

      INSERT INTO "BotProfile" ("id", "displayName", "createdAt", "firstSeenAt", "lastReadyAt")
      SELECT
        next_profile_id,
        profile_display_name,
        coalesce(bp."createdAt", CURRENT_TIMESTAMP),
        bp."firstSeenAt",
        bp."lastReadyAt"
      FROM (SELECT 1) AS source
      LEFT JOIN "BotProfile" AS bp ON bp."id" = 'docker-local'
      ON CONFLICT ("id") DO NOTHING;

      INSERT INTO "BotProfileConfig" (
        "id",
        "botProfileId",
        "configJson",
        "restartRequirement",
        "importedFromEnvAt",
        "createdAt",
        "updatedAt"
      )
      SELECT
        'migrated-' || substr(md5(next_profile_id), 1, 24),
        next_profile_id,
        cfg."configJson",
        cfg."restartRequirement",
        cfg."importedFromEnvAt",
        cfg."createdAt",
        cfg."updatedAt"
      FROM "BotProfileConfig" AS cfg
      WHERE cfg."botProfileId" = 'docker-local'
      ON CONFLICT ("botProfileId") DO NOTHING;

      UPDATE "RuntimeBinding"
      SET
        "botProfileId" = next_profile_id,
        "displayName" = coalesce("displayName", nullif(btrim(legacy.session_display_name), ''), legacy.session_wid, legacy.session_id)
      WHERE "id" = legacy.binding_id;
    END LOOP;
  END IF;

  DELETE FROM "RuntimeBinding"
  WHERE "id" = 'docker-local'
    AND "whatsAppSessionId" = 'docker-local'
    AND "envFile" IS NULL;

  DELETE FROM "WhatsAppSession" AS ws
  WHERE ws."id" = 'docker-local'
    AND ws."wid" IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "RuntimeBinding" AS rb
      WHERE rb."whatsAppSessionId" = ws."id"
    );

  DELETE FROM "BotProfile" AS bp
  WHERE bp."id" = 'docker-local'
    AND NOT EXISTS (
      SELECT 1 FROM "RuntimeBinding" AS rb
      WHERE rb."botProfileId" = bp."id"
    );
END $$;

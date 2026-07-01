-- Remove runtime/session rows created by the retired fallback-to-profile-id behavior.

DELETE FROM "RuntimeBinding"
WHERE "id" = ''
   OR "whatsAppSessionId" = ''
   OR (
     "botProfileId" = 'operator-console'
     AND "envFile" IS NULL
     AND "appPort" IS NULL
   );

DELETE FROM "WhatsAppSession" AS ws
WHERE (ws."id" = '' OR ws."id" = 'operator-console')
  AND ws."wid" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "RuntimeBinding" AS rb
    WHERE rb."whatsAppSessionId" = ws."id"
  );

-- Rename concrete bot deployments that still carry the retired docker-local id.

DO $$
DECLARE
  legacy record;
  base_binding_id text;
  next_binding_id text;
  suffix integer;
BEGIN
  FOR legacy IN
    SELECT "id" AS binding_id, "whatsAppSessionId" AS session_id
    FROM "RuntimeBinding"
    WHERE "whatsAppSessionId" <> 'docker-local'
      AND ("id" = 'docker-local' OR "id" LIKE '%docker-local%')
    ORDER BY "createdAt" ASC, "id" ASC
  LOOP
    base_binding_id := lower(regexp_replace('bot-' || legacy.session_id, '[^A-Za-z0-9_.-]+', '-', 'g'));
    base_binding_id := btrim(base_binding_id, '-');
    IF base_binding_id = '' OR base_binding_id = 'bot' THEN
      base_binding_id := lower(regexp_replace('bot-' || legacy.binding_id, '[^A-Za-z0-9_.-]+', '-', 'g'));
      base_binding_id := btrim(base_binding_id, '-');
    END IF;

    next_binding_id := base_binding_id;
    suffix := 2;
    WHILE EXISTS (SELECT 1 FROM "RuntimeBinding" WHERE "id" = next_binding_id AND "id" <> legacy.binding_id) LOOP
      next_binding_id := base_binding_id || '-' || suffix::text;
      suffix := suffix + 1;
    END LOOP;

    IF next_binding_id <> legacy.binding_id THEN
      UPDATE "RuntimeBinding"
      SET
        "id" = next_binding_id,
        "envFile" = '.env.' || next_binding_id
      WHERE "id" = legacy.binding_id;
    END IF;
  END LOOP;
END $$;

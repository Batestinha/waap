-- A registration and its later bot runtime use the same virtual desktop model.
-- Session ownership is temporary until the linker verifies the WhatsApp account.
CREATE TABLE "WhatsmeowCompanion" (
  "slot" INTEGER PRIMARY KEY CHECK ("slot" BETWEEN 1 AND 65535),
  "accountId" TEXT UNIQUE REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE,
  "sessionId" TEXT UNIQUE REFERENCES "WhatsAppSession"("id") ON DELETE CASCADE,
  "catalogue" INTEGER NOT NULL DEFAULT 1,
  "pendingKey" TEXT UNIQUE,
  "appliedKey" TEXT UNIQUE,
  "appliedDevice" TEXT,
  "manualExit" TEXT,
  "targetNumber" TEXT,
  "routeKey" UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  CHECK (num_nonnulls("accountId", "sessionId") = 1)
);

INSERT INTO "WhatsmeowCompanion" ("slot", "accountId")
SELECT row_number() OVER (ORDER BY "createdAt", "id"), "id" FROM "WhatsAppAccount";

-- Poll this single indexed row. Refresh the host projection only when routing inputs change.
CREATE TABLE "WhatsmeowRouteRevision" (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision BIGINT NOT NULL
);
INSERT INTO "WhatsmeowRouteRevision" VALUES (1, 1);
CREATE FUNCTION wabp_companion_routes_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "WhatsmeowRouteRevision" SET revision = revision + 1 WHERE id = 1;
  RETURN NULL;
END;
$$;
CREATE TRIGGER companion_route_membership AFTER INSERT OR DELETE ON "WhatsmeowCompanion"
FOR EACH STATEMENT EXECUTE FUNCTION wabp_companion_routes_changed();
CREATE TRIGGER companion_route_change AFTER UPDATE OF "accountId","sessionId","manualExit","targetNumber","routeKey" ON "WhatsmeowCompanion"
FOR EACH ROW WHEN (OLD IS DISTINCT FROM NEW) EXECUTE FUNCTION wabp_companion_routes_changed();
CREATE TRIGGER companion_route_phone AFTER UPDATE OF "phoneNumber","wid" ON "WhatsAppAccount"
FOR EACH ROW WHEN (OLD."phoneNumber" IS DISTINCT FROM NEW."phoneNumber" OR OLD.wid IS DISTINCT FROM NEW.wid) EXECUTE FUNCTION wabp_companion_routes_changed();
CREATE TRIGGER companion_workspace_membership AFTER INSERT OR DELETE ON "WhatsAppSession"
FOR EACH STATEMENT EXECUTE FUNCTION wabp_companion_routes_changed();
CREATE TRIGGER companion_workspace_change AFTER UPDATE OF "localAuthPath","whatsAppAccountId" ON "WhatsAppSession"
FOR EACH ROW WHEN (OLD."localAuthPath" IS DISTINCT FROM NEW."localAuthPath" OR OLD."whatsAppAccountId" IS DISTINCT FROM NEW."whatsAppAccountId")
EXECUTE FUNCTION wabp_companion_routes_changed();
CREATE TRIGGER companion_runtime_membership AFTER INSERT OR DELETE ON "RuntimeBinding"
FOR EACH STATEMENT EXECUTE FUNCTION wabp_companion_routes_changed();
CREATE TRIGGER companion_runtime_change AFTER UPDATE OF "whatsAppSessionId","whatsAppAccountId" ON "RuntimeBinding"
FOR EACH ROW WHEN (OLD."whatsAppSessionId" IS DISTINCT FROM NEW."whatsAppSessionId" OR OLD."whatsAppAccountId" IS DISTINCT FROM NEW."whatsAppAccountId")
EXECUTE FUNCTION wabp_companion_routes_changed();

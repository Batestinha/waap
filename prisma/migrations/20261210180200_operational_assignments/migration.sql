CREATE TABLE "OperationalAssignment" (
  "id" TEXT PRIMARY KEY, "targetKind" TEXT NOT NULL, "targetId" TEXT NOT NULL, "profileId" TEXT NOT NULL,
  "routeKind" TEXT NOT NULL CHECK ("routeKind" IN ('crew','solo')), "routeId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1, "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "OperationalAssignment_targetKind_targetId_profileId_key" ON "OperationalAssignment"("targetKind","targetId","profileId");
CREATE INDEX "OperationalAssignment_routeKind_routeId_active_idx" ON "OperationalAssignment"("routeKind","routeId","active");
CREATE TABLE "OperationalWork" (
  "id" TEXT PRIMARY KEY, "assignmentId" TEXT NOT NULL REFERENCES "OperationalAssignment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "workKey" TEXT NOT NULL, "state" TEXT NOT NULL DEFAULT 'WAITING' CHECK ("state" IN ('WAITING','LEASED','EXECUTING','DONE','UNCERTAIN')),
  "actorId" TEXT, "fence" INTEGER NOT NULL DEFAULT 0, "revision" INTEGER, "leaseUntil" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "OperationalWork_assignmentId_workKey_key" ON "OperationalWork"("assignmentId","workKey");
CREATE INDEX "OperationalWork_state_leaseUntil_idx" ON "OperationalWork"("state","leaseUntil");

-- One effective profile per account and chat. Direct choices win, as in UnitResolver.
WITH crews AS (
  SELECT jsonb_array_elements(COALESCE("valueJson"->'crews','[]'::jsonb)) AS c FROM "BotSetting" WHERE "key"='runtime.crews.v1'
), members AS (
  SELECT c->>'id' AS crew, c->>'employerBindingId' AS actor FROM crews
  UNION ALL SELECT c->>'id', w->>'bindingId' FROM crews, LATERAL jsonb_array_elements(COALESCE(c->'workers','[]'::jsonb)) w
), effective AS (
  SELECT DISTINCT ON (g."id") g."chatId", g."runtimeBindingId", p."scopeId", m.crew, p."directlyAttached",
    COALESCE(cm."isCommunity", FALSE) AS community
  FROM "GroupRegistry" g JOIN "ScopeGroup" p ON p."groupId"=g."id"
  LEFT JOIN "GroupCommunityMetadata" cm ON cm."groupId"=g."id" LEFT JOIN members m ON m.actor=g."runtimeBindingId"
  WHERE g."enrollmentStatus"='ENROLLED' AND NOT g."standsAside" AND NOT EXISTS (SELECT 1 FROM "DismantledChat" d WHERE d."chatId"=g."chatId")
  ORDER BY g."id", p."directlyAttached" DESC, p."id"
), routes AS (
  SELECT DISTINCT ON ("chatId","scopeId") * FROM effective
  ORDER BY "chatId","scopeId","directlyAttached" DESC,crew NULLS LAST,"runtimeBindingId"
)
INSERT INTO "OperationalAssignment" ("id","targetKind","targetId","profileId","routeKind","routeId")
SELECT 'assignment-'||md5("chatId"||':'||"scopeId"), CASE WHEN community THEN 'community' ELSE 'group' END,
 "chatId","scopeId",CASE WHEN crew IS NULL THEN 'solo' ELSE 'crew' END,COALESCE(crew,"runtimeBindingId") FROM routes;

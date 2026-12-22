ALTER TABLE "UnitAuthority" ADD COLUMN "assistancePolicy" TEXT NOT NULL DEFAULT 'APPROVAL'
  CHECK ("assistancePolicy" IN ('APPROVAL','MEMBERSHIP','ADMIN'));
CREATE TABLE "CrewAssistance" (
 "id" TEXT PRIMARY KEY, "unitId" TEXT NOT NULL, "crewId" TEXT NOT NULL, "revision" INTEGER NOT NULL,
 "chatId" TEXT NOT NULL, "kind" TEXT NOT NULL, "workId" TEXT UNIQUE, "schedule" JSONB,
 "dueAt" TIMESTAMP(3), "expiresAt" TIMESTAMP(3) NOT NULL, "status" TEXT NOT NULL, "reason" TEXT NOT NULL,
 "required" BOOLEAN NOT NULL DEFAULT false, "targetId" TEXT, "viaId" TEXT, "operation" TEXT,
 "proposal" TEXT, "approved" TEXT, "actor" TEXT, "version" INTEGER NOT NULL DEFAULT 1,
 "nextAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "CrewAssistance_crewId_nextAt_idx" ON "CrewAssistance" ("crewId","nextAt");
CREATE INDEX "CrewAssistance_unitId_status_idx" ON "CrewAssistance" ("unitId","status");
CREATE INDEX "CrewAssistance_expiresAt_idx" ON "CrewAssistance" ("expiresAt");
CREATE TABLE "CrewAccessAttempt" ("key" TEXT PRIMARY KEY, "requestId" TEXT NOT NULL,
 "operation" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);

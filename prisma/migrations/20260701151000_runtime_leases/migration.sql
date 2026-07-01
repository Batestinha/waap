-- Account-scoped runtime leases prevent duplicate workflow handling across linked devices.

CREATE TABLE "RuntimeLease" (
  "id" TEXT NOT NULL,
  "whatsAppAccountId" TEXT NOT NULL,
  "workflowKey" TEXT NOT NULL,
  "runtimeBindingId" TEXT NOT NULL,
  "fencingToken" INTEGER NOT NULL DEFAULT 1,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "RuntimeLease_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RuntimeLease_whatsAppAccountId_workflowKey_key"
  ON "RuntimeLease"("whatsAppAccountId", "workflowKey");
CREATE INDEX "RuntimeLease_runtimeBindingId_idx" ON "RuntimeLease"("runtimeBindingId");
CREATE INDEX "RuntimeLease_expiresAt_idx" ON "RuntimeLease"("expiresAt");

ALTER TABLE "RuntimeLease"
  ADD CONSTRAINT "RuntimeLease_whatsAppAccountId_fkey"
  FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RuntimeLease"
  ADD CONSTRAINT "RuntimeLease_runtimeBindingId_fkey"
  FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

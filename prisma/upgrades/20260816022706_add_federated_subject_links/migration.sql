-- CreateTable
CREATE TABLE "FederatedSubjectLink" (
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "FederatedSubjectLink_pkey" PRIMARY KEY ("issuer","subject","identityId")
);

-- CreateIndex
CREATE INDEX "FederatedSubjectLink_issuer_subject_revokedAt_idx" ON "FederatedSubjectLink"("issuer", "subject", "revokedAt");

-- CreateIndex
CREATE UNIQUE INDEX "FederatedSubjectLink_issuer_identityId_key" ON "FederatedSubjectLink"("issuer", "identityId");

-- AddForeignKey
ALTER TABLE "FederatedSubjectLink" ADD CONSTRAINT "FederatedSubjectLink_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "ActionRateLimit_runtimeBindingId_actorIdentityId_action_created" RENAME TO "ActionRateLimit_runtimeBindingId_actorIdentityId_action_cre_idx";

-- RenameIndex
ALTER INDEX "ActionRateLimit_runtimeBindingId_actorIdentityId_action_scopeKe" RENAME TO "ActionRateLimit_runtimeBindingId_actorIdentityId_action_sco_key";

-- RenameIndex
ALTER INDEX "FlowPrompt_flowSessionId_status_expiresAt_expirationNoticeSentA" RENAME TO "FlowPrompt_flowSessionId_status_expiresAt_expirationNoticeS_idx";

-- RenameIndex
ALTER INDEX "PluginDataMigration_whatsAppAccountId_pluginId_toDataVersion_ke" RENAME TO "PluginDataMigration_whatsAppAccountId_pluginId_toDataVersio_key";

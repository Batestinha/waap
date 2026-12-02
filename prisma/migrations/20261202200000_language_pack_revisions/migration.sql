ALTER TABLE "LanguagePackInstallation" ADD COLUMN "activeRevisionId" TEXT;

CREATE TABLE "LanguagePackRevision" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "installationId" TEXT NOT NULL REFERENCES "LanguagePackInstallation"("id") ON DELETE CASCADE,
  "sourceDigest" TEXT NOT NULL,
  "previousId" TEXT NOT NULL DEFAULT '',
  "state" TEXT NOT NULL,
  "sourceHashesJson" JSONB NOT NULL,
  "changedKeysJson" JSONB NOT NULL,
  "generatedJson" JSONB NOT NULL,
  "publicCatalogsJson" JSONB,
  "errorCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "LanguagePackRevision_installationId_previousId_sourceDigest_key"
  ON "LanguagePackRevision"("installationId", "previousId", "sourceDigest");
CREATE INDEX "LanguagePackRevision_installationId_createdAt_idx"
  ON "LanguagePackRevision"("installationId", "createdAt");

-- Move the existing encrypted reference into the shared router. Keep the legacy
-- setting readable during the transition. Model qualification gates new usage.
INSERT INTO "AssistantModelAccount" ("id", "label", "provider", "accessType", "model",
  "enabled", "conversationEnabled", "position", "encryptedCredential", "updatedAt")
SELECT 'legacy-language-pack-openai', 'Language pack (migrated)', 'openai', 'api', 'gpt-5.5',
  true, false, (SELECT COALESCE(MAX("position"), -1) + 1 FROM "AssistantModelAccount"),
  setting."valueJson"->>'encryptedSecretRef', CURRENT_TIMESTAMP
FROM "BotSetting" setting
WHERE setting."key" = 'openai.apiKey' AND setting."valueJson"->>'encryptedSecretRef' LIKE 'local:v1:%'
  AND NOT EXISTS (SELECT 1 FROM "AssistantModelAccount" existing
    WHERE existing."provider" = 'openai' AND existing."accessType" = 'api' AND existing."model" = 'gpt-5.5'
      AND existing."encryptedCredential" = setting."valueJson"->>'encryptedSecretRef')
ON CONFLICT ("id") DO NOTHING;

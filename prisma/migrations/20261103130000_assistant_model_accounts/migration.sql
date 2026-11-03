CREATE TABLE "AssistantModelAccount" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "accessType" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "endpoint" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "position" INTEGER NOT NULL,
    "encryptedCredential" TEXT,
    "identityJson" JSONB,
    "health" TEXT NOT NULL DEFAULT 'untested',
    "lastErrorCode" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "cooldownUntil" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantModelAccount_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AssistantModelAccount_provider_check"
      CHECK ("provider" IN ('openai', 'anthropic', 'google', 'openrouter', 'ollama')),
    CONSTRAINT "AssistantModelAccount_accessType_check"
      CHECK ("accessType" IN ('api', 'subscription')),
    CONSTRAINT "AssistantModelAccount_subscription_provider_check"
      CHECK ("accessType" = 'api' OR "provider" IN ('openai', 'anthropic'))
);

CREATE INDEX "AssistantModelAccount_position_idx" ON "AssistantModelAccount"("position");

-- Each stored key becomes an account. Only providers an enabled scope already
-- selects start active, so upgrading adds no new destination for group messages.
-- The legacy settings stay in place for rollback and are deleted after verification.
INSERT INTO "AssistantModelAccount"
  ("id", "label", "provider", "accessType", "model", "endpoint", "enabled", "position", "encryptedCredential", "updatedAt")
SELECT
  'migrated-' || legacy.provider,
  legacy.label || ' API',
  legacy.provider,
  'api',
  legacy.model,
  (SELECT NULLIF(instance."configJson"->'model'->>'endpoint', '')
     FROM "PluginInstance" instance
     WHERE instance."pluginId" = 'official.nl-assistant' AND instance."enabled"
       AND instance."configJson"->'model'->>'provider' = legacy.provider
     ORDER BY instance."id" LIMIT 1),
  legacy.selected,
  ROW_NUMBER() OVER (ORDER BY legacy.selected DESC, legacy.provider) - 1,
  setting."valueJson"->>'encryptedSecretRef',
  CURRENT_TIMESTAMP
FROM (
  SELECT defaults.*, EXISTS (
    SELECT 1 FROM "PluginInstance" instance
    WHERE instance."pluginId" = 'official.nl-assistant' AND instance."enabled"
      AND instance."configJson"->'model'->>'provider' = defaults.provider
  ) AS selected
  FROM (VALUES
    ('openai', 'OpenAI', 'gpt-5.5'),
    ('anthropic', 'Anthropic', 'claude-sonnet-4-5'),
    ('google', 'Google Gemini', 'gemini-2.5-pro'),
    ('openrouter', 'OpenRouter', 'openai/gpt-5.5'),
    ('ollama', 'Ollama', 'llama3.1')
  ) AS defaults(provider, label, model)
) AS legacy
JOIN "BotSetting" setting ON setting."key" = 'modelCredentials.' || legacy.provider || '.apiKey'
WHERE COALESCE(setting."valueJson"->>'encryptedSecretRef', '') <> '';

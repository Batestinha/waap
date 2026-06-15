CREATE TYPE "ConfigRestartRequirement" AS ENUM ('NO_RESTART', 'BOT_INSTANCE_RESTART', 'PLATFORM_RESTART');

CREATE TABLE "BotInstanceConfig" (
    "id" TEXT NOT NULL,
    "botInstanceId" TEXT NOT NULL,
    "configJson" JSONB NOT NULL,
    "restartRequirement" "ConfigRestartRequirement" NOT NULL DEFAULT 'BOT_INSTANCE_RESTART',
    "importedFromEnvAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotInstanceConfig_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RuntimeSetting" (
    "id" TEXT NOT NULL,
    "botInstanceId" TEXT,
    "key" TEXT NOT NULL,
    "valueJson" JSONB NOT NULL,
    "restartRequirement" "ConfigRestartRequirement" NOT NULL DEFAULT 'NO_RESTART',
    "description" TEXT,
    "importedFromEnvAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RuntimeSetting_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BotInstanceConfig_botInstanceId_key" ON "BotInstanceConfig"("botInstanceId");
CREATE INDEX "BotInstanceConfig_updatedAt_idx" ON "BotInstanceConfig"("updatedAt");

CREATE UNIQUE INDEX "RuntimeSetting_botInstanceId_key_key" ON "RuntimeSetting"("botInstanceId", "key");
CREATE INDEX "RuntimeSetting_key_idx" ON "RuntimeSetting"("key");
CREATE INDEX "RuntimeSetting_restartRequirement_idx" ON "RuntimeSetting"("restartRequirement");

ALTER TABLE "BotInstanceConfig" ADD CONSTRAINT "BotInstanceConfig_botInstanceId_fkey" FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RuntimeSetting" ADD CONSTRAINT "RuntimeSetting_botInstanceId_fkey" FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "BotProfileConfig" ALTER COLUMN "restartRequirement" SET DEFAULT 'NO_RESTART';

UPDATE "BotProfileConfig"
SET "restartRequirement" = 'NO_RESTART'
WHERE "restartRequirement" = 'BOT_PROFILE_RESTART';

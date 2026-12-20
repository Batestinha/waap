-- Package signing is retired. Preserve every installed artifact and its checksum.
BEGIN;
UPDATE "PluginInstallation" SET "sourceKind" = 'ARCHIVE'
WHERE "sourceKind" = 'SIGNED_BUNDLE';

-- AlterEnum
CREATE TYPE "PluginSourceKind_new" AS ENUM ('BUNDLED', 'DIRECTORY', 'ARCHIVE', 'NPM', 'GIT');
ALTER TABLE "PluginInstallation" ALTER COLUMN "sourceKind" TYPE "PluginSourceKind_new" USING ("sourceKind"::text::"PluginSourceKind_new");
ALTER TYPE "PluginSourceKind" RENAME TO "PluginSourceKind_old";
ALTER TYPE "PluginSourceKind_new" RENAME TO "PluginSourceKind";
DROP TYPE "PluginSourceKind_old";

-- AlterTable
ALTER TABLE "PluginDefinition" DROP COLUMN "signatureJson";

-- AlterTable
ALTER TABLE "PluginInstallation" DROP COLUMN "signatureJson",
DROP COLUMN "signerKeyId";

-- Obsolete publisher-key configuration must not remain as an editable override.
DELETE FROM "RuntimeSetting" WHERE "key" = 'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON';
DELETE FROM "BotSetting" WHERE "key" = 'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON';
UPDATE "RuntimeBindingConfig"
SET "configJson" = "configJson" - 'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON', "updatedAt" = CURRENT_TIMESTAMP
WHERE "configJson" ? 'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON';
COMMIT;

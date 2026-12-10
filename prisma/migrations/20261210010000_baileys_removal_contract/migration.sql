-- Baileys removal, contract step (12-10, R3). WABP has run on whatsmeow only since R2 (#361, live 2026-12-09 23:43Z).
-- Nothing reads WhatsAppProviderMethodPolicy or ProviderMethodWorkItem since R2 removed the provider choice and the
-- provider coverage page; both held no rows. The Baileys provider links are no bot devices any more (their logins were
-- deleted on 12-09) and R2 already ignores them. Runtime binding settings drop the keys that chose or configured a
-- second provider; nothing reads them. A copy of the deleted rows and settings was taken before this ran.
DELETE FROM "WhatsAppProviderLink" WHERE "providerId" = 'baileys';

UPDATE "RuntimeBindingConfig"
SET "configJson" = "configJson" - 'WA_PRIMARY_TRANSPORT_PROVIDER' - 'WA_BAILEYS_AUTH_PATH' - 'WA_BAILEYS_PASSKEY_SIGNER_MODULE'
WHERE jsonb_typeof("configJson") = 'object'
  AND jsonb_exists_any("configJson", ARRAY['WA_PRIMARY_TRANSPORT_PROVIDER', 'WA_BAILEYS_AUTH_PATH', 'WA_BAILEYS_PASSKEY_SIGNER_MODULE']);

DROP TABLE IF EXISTS "WhatsAppProviderMethodPolicy";
DROP TABLE IF EXISTS "ProviderMethodWorkItem";
DROP TYPE IF EXISTS "ProviderMethodCoverageStatus";
DROP TYPE IF EXISTS "ProviderMethodWorkItemStatus";

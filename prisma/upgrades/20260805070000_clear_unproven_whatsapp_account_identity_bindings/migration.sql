BEGIN;

-- Migration 20260805050000 inferred account bindings from an exact WID match.
-- An exact stored address is not provider evidence that two PN/LID principals
-- are the same authenticated account, so those bindings cannot be trusted.
-- Keep every account and identity record intact and let an authenticated
-- provider observation bind the account again through IdentityAddressService.
UPDATE "WhatsAppAccount"
SET "identityId" = NULL
WHERE "identityId" IS NOT NULL;

COMMIT;

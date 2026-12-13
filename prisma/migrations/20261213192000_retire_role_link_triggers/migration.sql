BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The account trigger outlived the role tables and still ran when a bot linked its identity.
DROP TRIGGER IF EXISTS reconcile_linked_bot ON "WhatsAppAccount";
DROP FUNCTION IF EXISTS reconcile_bot_role_restriction();
DROP FUNCTION IF EXISTS revoke_bot_delegations(text, text);
DROP FUNCTION IF EXISTS check_human_role_grant();

COMMIT;

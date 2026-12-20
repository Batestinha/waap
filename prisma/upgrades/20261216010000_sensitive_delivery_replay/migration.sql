-- Never merge historical challenges or silently switch HMAC keys on failover.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM (
  SELECT "fingerprintKeyNamespace", "fingerprintKeyId" FROM "TopomareMfaWhatsappReceipt"
  UNION SELECT "fingerprintKeyNamespace", "fingerprintKeyId" FROM "TopomareMfaWhatsappRateWindow"
 ) keys GROUP BY "fingerprintKeyNamespace" HAVING count(*) > 1)
 THEN RAISE EXCEPTION 'Conflicting delivery fingerprint keys require reconciliation'; END IF;
END $$;
CREATE UNIQUE INDEX "SensitiveDelivery_namespace_purpose_challenge_key"
 ON "TopomareMfaWhatsappReceipt" ("fingerprintKeyNamespace", purpose, "challengeHmac");
COMMIT;

-- Community link and unlink are stable whatsmeow-owned operations. Provider
-- policy rows for these methods represented invalid alternate routing paths.
DELETE FROM "WhatsAppProviderMethodPolicy"
WHERE "methodName" IN ('linkCommunityGroup', 'unlinkCommunityGroup');

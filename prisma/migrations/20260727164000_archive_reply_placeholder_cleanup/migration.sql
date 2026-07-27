-- Retained reply snapshots created by older transport adapters can contain
-- placeholder tokens instead of the quoted message. Keep the reply link and
-- media/type context while removing content that was never user-visible text.
UPDATE "WaMessageReply"
SET "targetBodyText" = ''
WHERE lower(trim(COALESCE("targetBodyText", ''))) IN (
    '[media]',
    '[protocol]',
    '[sticker]',
    '[text]',
    '[unknown]'
);

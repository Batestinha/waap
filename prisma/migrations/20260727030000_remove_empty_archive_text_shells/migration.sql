-- Empty textual transport observations are provisional in the canonical
-- archive pipeline. Remove their old visible projections after replay so
-- exports no longer render transport type labels as if they were messages.
DELETE FROM "WaMessageSearchDocument" document
USING "WaMessage" message
WHERE document."waMessageId" = message."id"
  AND message."hasMedia" = false
  AND btrim(document."bodyText") = ''
  AND lower(message."messageType") IN (
    'chat',
    'conversation',
    'extended_text',
    'extendedtextmessage',
    'text',
    'unknown'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "WaMessageReaction" reaction
    WHERE reaction."sourceWaMessageId" = message."id"
  );

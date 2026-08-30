-- The whatsmeow daemon keeps its durable poll registry in a dedicated schema.
-- Re-run the receipt backfill against that authoritative schema for databases
-- where the original archive migration could only see the public search path.
DO $$
BEGIN
  IF to_regclass('whatsmeow.wabp_poll_vote_history') IS NOT NULL
     AND to_regclass('whatsmeow.wabp_poll_creations') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'whatsmeow'
          AND table_name = 'wabp_poll_vote_history'
          AND column_name = 'received_at'
     )
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'whatsmeow'
          AND table_name = 'wabp_poll_creations'
          AND column_name = 'vote_receipt_history_started_at'
     ) THEN
    EXECUTE $backfill$
      UPDATE "WaObjectStateEvent" AS archived
         SET "receivedAt" = source_receipts.first_received_at AT TIME ZONE 'UTC'
        FROM "RuntimeBinding" AS binding
        JOIN "WhatsAppAccount" AS account
          ON account.id = binding."whatsAppAccountId"
        JOIN (
          SELECT history.account_id,
                 history.source_wa_msg_id,
                 MIN(history.received_at) AS first_received_at
            FROM whatsmeow.wabp_poll_vote_history AS history
            JOIN whatsmeow.wabp_poll_creations AS creation
              ON creation.account_id = history.account_id
             AND creation.canonical_message_id = history.canonical_message_id
           WHERE creation.vote_receipt_history_started_at IS NOT NULL
           GROUP BY history.account_id,
                    history.source_wa_msg_id
        ) AS source_receipts
          ON source_receipts.account_id = account.wid
       WHERE archived."runtimeBindingId" = binding.id
         AND source_receipts.source_wa_msg_id = archived."sourceWaMsgId"
         AND archived."eventKind" = 'POLL_VOTE'
         AND archived."receivedAt" IS NULL
    $backfill$;
  END IF;
END $$;

-- Recompute review flags after the corrected backfill. A conflict remains
-- review-required only when at least one member still has no durable receipt.
UPDATE "WaObjectStateEvent"
   SET "receiptOrderingReviewRequired" = false
 WHERE "eventKind" = 'POLL_VOTE'
   AND "receiptOrderingReviewRequired" = true;

WITH ambiguous AS (
  SELECT "runtimeBindingId",
         "targetWaMsgId",
         "actorWid",
         date_trunc('second', "occurredAt") AS interaction_second
    FROM "WaObjectStateEvent"
   WHERE "eventKind" = 'POLL_VOTE'
   GROUP BY "runtimeBindingId",
            "targetWaMsgId",
            "actorWid",
            date_trunc('second', "occurredAt")
  HAVING COUNT(DISTINCT "sourceWaMsgId") > 1
     AND COUNT(*) FILTER (WHERE "receivedAt" IS NULL) > 0
)
UPDATE "WaObjectStateEvent" AS archived
   SET "receiptOrderingReviewRequired" = true
  FROM ambiguous
 WHERE archived."runtimeBindingId" = ambiguous."runtimeBindingId"
   AND archived."targetWaMsgId" = ambiguous."targetWaMsgId"
   AND archived."actorWid" IS NOT DISTINCT FROM ambiguous."actorWid"
   AND date_trunc('second', archived."occurredAt") = ambiguous.interaction_second
   AND archived."eventKind" = 'POLL_VOTE';

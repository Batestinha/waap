ALTER TABLE "WaMessage"
  ADD COLUMN "archiveDisposition" TEXT NOT NULL DEFAULT 'user_content',
  ADD COLUMN "archiveDiagnosticType" TEXT,
  ADD COLUMN "transportProviderId" TEXT,
  ADD COLUMN "archiveObservationKind" TEXT,
  ADD COLUMN "archiveSourceEventId" TEXT,
  ADD COLUMN "archiveDetectedObjectTypes" JSONB;

ALTER TABLE "WaMessage"
  ADD CONSTRAINT "WaMessage_archiveDisposition_check"
    CHECK ("archiveDisposition" IN (
      'user_content',
      'semantic_system',
      'technical_hidden',
      'unsupported_diagnostic'
    )),
  ADD CONSTRAINT "WaMessage_archiveObservationKind_check"
    CHECK (
      "archiveObservationKind" IS NULL
      OR "archiveObservationKind" IN ('content', 'update', 'system')
    ),
  ADD CONSTRAINT "WaMessage_archiveDetectedObjectTypes_check"
    CHECK (
      "archiveDetectedObjectTypes" IS NULL
      OR jsonb_typeof("archiveDetectedObjectTypes") = 'array'
    );

CREATE INDEX "WaMessage_runtimeBindingId_archiveDisposition_timestamp_idx"
  ON "WaMessage"("runtimeBindingId", "archiveDisposition", "timestamp");

-- Meaningful WhatsApp state changes remain visible, but render as system
-- activity rather than as ordinary incoming/outgoing chat bubbles.
UPDATE "WaMessage"
SET "archiveDisposition" = 'semantic_system'
WHERE lower(replace(replace(trim("messageType"), '-', '_'), ' ', '_')) IN (
  'disappearing',
  'disappearing_message',
  'disappearing_messages',
  'disappearing_mode',
  'ephemeral_setting',
  'ephemeral_setting_change',
  'message_deleted',
  'pin',
  'pin_in_chat',
  'pin_in_chat_message',
  'pin_message',
  'reaction',
  'revoked',
  'unpin',
  'unpin_in_chat',
  'unpin_message'
);

-- Protocol and device-control traffic is useful only as retained diagnostic
-- ledger data. It must not become a searchable message or exported bubble.
UPDATE "WaMessage"
SET
  "archiveDisposition" = 'technical_hidden',
  "archiveDiagnosticType" = 'technical_message_type:' || lower(replace(replace(trim("messageType"), '-', '_'), ' ', '_'))
WHERE lower(replace(replace(trim("messageType"), '-', '_'), ' ', '_')) IN (
  'app_state_sync_key_share',
  'ciphertext',
  'debug',
  'device_sent',
  'device_sent_message',
  'e2e_notification',
  'gp2',
  'history_sync_notification',
  'initial_security_notification_setting_sync',
  'media_notify',
  'medianotify',
  'message_history_bundle',
  'multi_device_sync',
  'notification',
  'protocol',
  'protocol_message',
  'protocolmessage',
  'sender_key_distribution',
  'sender_key_distribution_message',
  'senderkeydistributionmessage',
  'system'
);

-- Album messages are envelopes; the child image/video messages are archived
-- independently. Only hide empty envelopes so a future rich album mapping can
-- remain visible.
UPDATE "WaMessage" AS message
SET
  "archiveDisposition" = 'technical_hidden',
  "archiveDiagnosticType" = 'album_envelope'
WHERE lower(trim(message."messageType")) = 'album'
  AND message."bodyHash" IS NULL
  AND NOT message."hasMedia"
  AND (message."payloadJson" IS NULL OR jsonb_typeof(message."payloadJson") = 'null')
  AND NOT EXISTS (
    SELECT 1 FROM "WaMessageMedia" AS media WHERE media."waMessageId" = message.id
  )
  AND (
    NOT EXISTS (
      SELECT 1
      FROM "WaMessageSearchDocument" AS document
      WHERE document."waMessageId" = message.id
    )
    OR EXISTS (
      SELECT 1
      FROM "WaMessageSearchDocument" AS document
      WHERE document."waMessageId" = message.id
        AND lower(trim(document."bodyText")) IN ('', '[album]', '[media]')
    )
  );

-- Poll updates are represented by WaObjectStateEvent rows, so the source
-- transport row is retained for replay/diagnostics but never projected as a
-- second user-facing bubble.
UPDATE "WaMessage"
SET
  "archiveDisposition" = 'technical_hidden',
  "archiveDiagnosticType" = 'object_update_shell'
WHERE lower(trim("messageType")) = 'poll_update';

-- Legacy generic poll shells and bracket placeholders contain no recoverable
-- poll definition. A poll row with readable text stays visible.
UPDATE "WaMessage" AS message
SET
  "archiveDisposition" = 'unsupported_diagnostic',
  "archiveDiagnosticType" = 'missing_payload:poll'
WHERE lower(trim(message."messageType")) = 'poll'
  AND NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'poll',
    false
  )
  AND EXISTS (
    SELECT 1
    FROM "WaMessageSearchDocument" AS document
    WHERE document."waMessageId" = message.id
      AND lower(trim(document."bodyText")) IN ('', '[poll]', '[poll update]', '[poll_update]')
  );

-- Preserve readable fallback text for an incomplete structured object, while
-- recording why the rich representation was unavailable.
UPDATE "WaMessage" AS message
SET "archiveDiagnosticType" = 'missing_payload:' || lower(trim(message."messageType"))
WHERE CASE lower(trim(message."messageType"))
  WHEN 'poll_creation' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'poll',
    false
  )
  WHEN 'location' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'location',
    false
  )
  WHEN 'scheduled_event_creation' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'event',
    false
  )
  WHEN 'event_creation' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'event',
    false
  )
  WHEN 'vcard' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'contacts',
    false
  )
  WHEN 'multi_vcard' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'contacts',
    false
  )
  WHEN 'buttons_response' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'interactive_response',
    false
  )
  WHEN 'list_response' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'interactive_response',
    false
  )
  WHEN 'template_button_reply' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'interactive_response',
    false
  )
  WHEN 'interactive_response' THEN NOT COALESCE(
    jsonb_typeof(message."payloadJson") = 'object'
    AND message."payloadJson"->>'version' = '1'
    AND message."payloadJson"->>'kind' = 'interactive_response',
    false
  )
  ELSE false
END;

UPDATE "WaMessage" AS message
SET
  "archiveDisposition" = 'unsupported_diagnostic',
  "archiveDiagnosticType" = COALESCE(message."archiveDiagnosticType", 'incomplete_structured_object')
WHERE message."archiveDiagnosticType" LIKE 'missing_payload:%'
  AND NOT message."hasMedia"
  AND NOT EXISTS (
    SELECT 1 FROM "WaMessageMedia" AS media WHERE media."waMessageId" = message.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "WaMessageSearchDocument" AS document
    WHERE document."waMessageId" = message.id
      AND btrim(document."bodyText") <> ''
      AND lower(trim(document."bodyText")) NOT IN (
        '[poll]',
        '[poll creation]',
        '[poll_creation]',
        '[location]',
        '[event]',
        '[contact]',
        '[contacts]',
        '[interactive response]',
        '[interactive_response]'
      )
  )
  AND (
    message."bodyHash" IS NULL
    OR EXISTS (
      SELECT 1
      FROM "WaMessageSearchDocument" AS document
      WHERE document."waMessageId" = message.id
        AND lower(trim(document."bodyText")) IN (
          '[poll]',
          '[poll creation]',
          '[poll_creation]',
          '[location]',
          '[event]',
          '[contact]',
          '[contacts]',
          '[interactive response]',
          '[interactive_response]'
        )
    )
  );

-- Empty unknown and text-like projections cannot be represented faithfully.
UPDATE "WaMessage" AS message
SET
  "archiveDisposition" = CASE
    WHEN lower(trim(message."messageType")) = 'unknown' THEN 'unsupported_diagnostic'
    ELSE 'technical_hidden'
  END,
  "archiveDiagnosticType" = CASE
    WHEN lower(trim(message."messageType")) = 'unknown'
      AND EXISTS (
        SELECT 1
        FROM "WaMessageSearchDocument" AS document
        WHERE document."waMessageId" = message.id
          AND lower(trim(document."bodyText")) NOT IN ('', '[unknown]', '[text]')
      ) THEN 'unsupported_provider_object'
    WHEN lower(trim(message."messageType")) = 'unknown' THEN 'empty_unknown'
    ELSE 'empty_text_shell'
  END
WHERE lower(trim(message."messageType")) IN (
  'unknown',
  'text',
  'conversation',
  'extended_text',
  'extended_text_message',
  'extendedtextmessage'
)
  AND NOT message."hasMedia"
  AND (message."payloadJson" IS NULL OR jsonb_typeof(message."payloadJson") = 'null')
  AND (
    EXISTS (
      SELECT 1
      FROM "WaMessageSearchDocument" AS document
      WHERE document."waMessageId" = message.id
        AND CASE lower(trim(message."messageType"))
          WHEN 'unknown' THEN btrim(document."bodyText") = ''
            OR (
              char_length(btrim(document."bodyText")) BETWEEN 3 AND 82
              AND btrim(document."bodyText") LIKE '[%]'
            )
          ELSE btrim(document."bodyText") = ''
        END
    )
    OR (
      message."bodyHash" IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM "WaMessageSearchDocument" AS document
        WHERE document."waMessageId" = message.id
      )
    )
  );

-- A media type without retained metadata or a downloadable record is an
-- operator diagnostic, not a useful transcript bubble.
UPDATE "WaMessage" AS message
SET
  "archiveDisposition" = 'unsupported_diagnostic',
  "archiveDiagnosticType" = 'missing_media:' || lower(trim(message."messageType"))
WHERE lower(trim(message."messageType")) IN (
  'audio',
  'document',
  'image',
  'media',
  'ptt',
  'sticker',
  'video'
)
  AND NOT message."hasMedia"
  AND message."bodyHash" IS NULL
  AND (message."payloadJson" IS NULL OR jsonb_typeof(message."payloadJson") = 'null')
  AND NOT EXISTS (
    SELECT 1 FROM "WaMessageMedia" AS media WHERE media."waMessageId" = message.id
  );

-- User-facing archive queries are driven by WaMessageSearchDocument. Removing
-- only those projections keeps the durable ledger, reply/media metadata, and
-- replay identity available for later enrichment.
DELETE FROM "WaMessageSearchDocument" AS document
USING "WaMessage" AS message
WHERE document."waMessageId" = message.id
  AND document."redactedAt" IS NULL
  AND message."archiveDisposition" IN ('technical_hidden', 'unsupported_diagnostic');

-- The ledger owns the canonical provider message type. Correct only retained,
-- non-redacted user-facing projections; redaction tombstones and hidden rows
-- are deliberately left untouched.
UPDATE "WaMessageSearchDocument" AS document
SET "messageType" = message."messageType"
FROM "WaMessage" AS message
WHERE document."waMessageId" = message.id
  AND document."redactedAt" IS NULL
  AND message."archiveDisposition" IN ('user_content', 'semantic_system')
  AND btrim(message."messageType") <> ''
  AND document."messageType" IS DISTINCT FROM message."messageType";

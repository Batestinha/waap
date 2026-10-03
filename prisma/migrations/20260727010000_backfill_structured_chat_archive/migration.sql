-- Finish the one-way conversion of archive rows that predate structured
-- reactions, media captions, and mention occurrences. No runtime compatibility
-- path is retained after this migration.

-- Flattened reaction rows did not retain the target message ID. Attach each
-- such row to the nearest preceding transcript message in the same chat, which
-- is the only target relationship preserved by the old chronological archive.
DROP INDEX "WaMessageReaction_runtimeBindingId_targetWaMsgId_reactorWid_key";

WITH inferred_targets AS (
  SELECT
    reaction."id" AS "reactionId",
    target."waMsgId" AS "targetWaMsgId"
  FROM "WaMessageReaction" reaction
  JOIN "WaMessage" source
    ON source."id" = reaction."sourceWaMessageId"
  JOIN LATERAL (
    SELECT candidate."waMsgId"
    FROM "WaMessage" candidate
    JOIN "WaMessageSearchDocument" document
      ON document."waMessageId" = candidate."id"
    WHERE candidate."runtimeBindingId" = source."runtimeBindingId"
      AND candidate."chatId" = source."chatId"
      AND (
        candidate."timestamp" < source."timestamp"
        OR (
          candidate."timestamp" = source."timestamp"
          AND candidate."id" < source."id"
        )
      )
    ORDER BY candidate."timestamp" DESC, candidate."id" DESC
    LIMIT 1
  ) target ON true
  WHERE reaction."targetWaMsgId" = source."waMsgId"
)
UPDATE "WaMessageReaction" reaction
SET "targetWaMsgId" = inferred_targets."targetWaMsgId"
FROM inferred_targets
WHERE reaction."id" = inferred_targets."reactionId";

-- Discard only reaction events whose old representation contains no usable
-- predecessor at all. Keeping them would create invisible, self-targeted data.
DELETE FROM "WaMessageReaction" reaction
USING "WaMessage" source
WHERE source."id" = reaction."sourceWaMessageId"
  AND reaction."targetWaMsgId" = source."waMsgId";

-- WhatsApp keeps one current reaction per reactor and target. If multiple old
-- events collapse onto the same pair, retain the latest state.
DELETE FROM "WaMessageReaction" older
USING "WaMessageReaction" newer
WHERE older."runtimeBindingId" = newer."runtimeBindingId"
  AND older."targetWaMsgId" = newer."targetWaMsgId"
  AND older."reactorWid" = newer."reactorWid"
  AND (
    older."reactedAt" < newer."reactedAt"
    OR (older."reactedAt" = newer."reactedAt" AND older."id" < newer."id")
  );

CREATE UNIQUE INDEX "WaMessageReaction_runtimeBindingId_targetWaMsgId_reactorWid_key"
  ON "WaMessageReaction"("runtimeBindingId", "targetWaMsgId", "reactorWid");

-- Old media transcript rows combined a synthetic type marker, caption, and
-- MIME type. Keep only the user-authored caption; media metadata remains in
-- WaMessageMedia and is rendered separately.
WITH cleaned_media AS (
  SELECT
    document."id",
    btrim(
      regexp_replace(
        regexp_replace(
          document."bodyText",
          '^\[(image|video|audio|document|sticker)\][[:space:]]*',
          '',
          'i'
        ),
        '(^|[[:space:]])(image|video|audio|application)/[[:alnum:].+_-]+$',
        '',
        'i'
      )
    ) AS "bodyText"
  FROM "WaMessageSearchDocument" document
  JOIN "WaMessage" message
    ON message."id" = document."waMessageId"
  WHERE message."hasMedia" = true
    AND document."bodyText" ~* '^\[(image|video|audio|document|sticker)\]'
)
UPDATE "WaMessageSearchDocument" document
SET "bodyText" = cleaned_media."bodyText",
    "bodyLength" = char_length(cleaned_media."bodyText")
FROM cleaned_media
WHERE document."id" = cleaned_media."id";

-- Recover occurrence coordinates for mentions that were previously stored as
-- a de-duplicated WID list.
UPDATE "WaMessageMention" mention
SET "startOffset" = strpos(document."bodyText", mention."token") - 1,
    "length" = char_length(mention."token")
FROM "WaMessageSearchDocument" document
WHERE document."id" = mention."searchDocumentId"
  AND strpos(document."bodyText", mention."token") > 0
  AND mention."startOffset" IS NULL;

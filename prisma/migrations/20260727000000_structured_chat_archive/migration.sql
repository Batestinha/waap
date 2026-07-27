-- Hard cutover from flattened archive strings to structured replies, mentions, and reactions.
CREATE TABLE "WaMessageReply" (
    "id" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "targetWaMsgId" TEXT NOT NULL,
    "targetAuthorWid" TEXT,
    "targetMessageType" TEXT,
    "targetBodyText" TEXT,
    "targetHasMedia" BOOLEAN,
    CONSTRAINT "WaMessageReply_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WaMessageReaction" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "sourceWaMessageId" TEXT NOT NULL,
    "targetWaMsgId" TEXT NOT NULL,
    "reactorWid" TEXT NOT NULL,
    "emoji" TEXT NOT NULL,
    "removed" BOOLEAN NOT NULL DEFAULT false,
    "reactedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WaMessageReaction_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "WaMessageMention"
  ADD COLUMN "token" TEXT,
  ADD COLUMN "startOffset" INTEGER,
  ADD COLUMN "length" INTEGER,
  ADD COLUMN "ordinal" INTEGER;

-- Preserve every previously archived quote, including targets no longer retained.
INSERT INTO "WaMessageReply" (
  "id", "waMessageId", "targetWaMsgId", "targetAuthorWid",
  "targetMessageType", "targetBodyText", "targetHasMedia"
)
SELECT
  'archive-reply-' || source."id",
  source."id",
  source."quotedMsgId",
  target."authorWid",
  target."messageType",
  target_doc."bodyText",
  target."hasMedia"
FROM "WaMessage" source
LEFT JOIN "WaMessage" target
  ON target."runtimeBindingId" = source."runtimeBindingId"
 AND target."waMsgId" = source."quotedMsgId"
LEFT JOIN "WaMessageSearchDocument" target_doc
  ON target_doc."waMessageId" = target."id"
WHERE source."quotedMsgId" IS NOT NULL;

-- Convert reaction pseudo-messages to events. A following replay supplies exact
-- target IDs for providers whose flattened archive did not retain them.
INSERT INTO "WaMessageReaction" (
  "id", "runtimeBindingId", "sourceWaMessageId", "targetWaMsgId",
  "reactorWid", "emoji", "removed", "reactedAt"
)
SELECT
  'archive-reaction-' || message."id",
  message."runtimeBindingId",
  message."id",
  COALESCE(message."quotedMsgId", message."waMsgId"),
  COALESCE(message."authorWid", ''),
  regexp_replace(document."bodyText", '^\[reaction\]\s*', ''),
  false,
  message."timestamp"
FROM "WaMessage" message
JOIN "WaMessageSearchDocument" document
  ON document."waMessageId" = message."id"
WHERE lower(message."messageType") = 'reaction'
   OR document."bodyText" ~* '^\[reaction\]';

-- Reaction events are rendered on their target and are never transcript rows.
DELETE FROM "WaMessageSearchDocument" document
USING "WaMessageReaction" reaction
WHERE document."waMessageId" = reaction."sourceWaMessageId";

DELETE FROM "WaMessageReaction" older
USING "WaMessageReaction" newer
WHERE older."runtimeBindingId" = newer."runtimeBindingId"
  AND older."targetWaMsgId" = newer."targetWaMsgId"
  AND older."reactorWid" = newer."reactorWid"
  AND (
    older."reactedAt" < newer."reactedAt"
    OR (older."reactedAt" = newer."reactedAt" AND older."id" < newer."id")
  );

WITH ordered_mentions AS (
  SELECT
    "id",
    '@' || split_part(split_part("mentionedWid", '@', 1), ':', 1) AS token,
    row_number() OVER (
      PARTITION BY "searchDocumentId"
      ORDER BY "mentionedWid", "id"
    ) - 1 AS ordinal
  FROM "WaMessageMention"
)
UPDATE "WaMessageMention" mention
SET "token" = ordered_mentions.token,
    "ordinal" = ordered_mentions.ordinal
FROM ordered_mentions
WHERE ordered_mentions."id" = mention."id";

ALTER TABLE "WaMessageMention"
  ALTER COLUMN "token" SET NOT NULL,
  ALTER COLUMN "ordinal" SET NOT NULL;

DROP INDEX "WaMessageMention_searchDocumentId_mentionedWid_key";
CREATE UNIQUE INDEX "WaMessageMention_searchDocumentId_ordinal_key"
  ON "WaMessageMention"("searchDocumentId", "ordinal");
CREATE UNIQUE INDEX "WaMessageReply_waMessageId_key" ON "WaMessageReply"("waMessageId");
CREATE INDEX "WaMessageReply_targetWaMsgId_idx" ON "WaMessageReply"("targetWaMsgId");
CREATE UNIQUE INDEX "WaMessageReaction_sourceWaMessageId_key" ON "WaMessageReaction"("sourceWaMessageId");
CREATE INDEX "WaMessageReaction_runtimeBindingId_targetWaMsgId_reactedAt_idx"
  ON "WaMessageReaction"("runtimeBindingId", "targetWaMsgId", "reactedAt");
CREATE INDEX "WaMessageReaction_runtimeBindingId_reactorWid_reactedAt_idx"
  ON "WaMessageReaction"("runtimeBindingId", "reactorWid", "reactedAt");
CREATE UNIQUE INDEX "WaMessageReaction_runtimeBindingId_targetWaMsgId_reactorWid_key"
  ON "WaMessageReaction"("runtimeBindingId", "targetWaMsgId", "reactorWid");

ALTER TABLE "WaMessageReply"
  ADD CONSTRAINT "WaMessageReply_waMessageId_fkey"
  FOREIGN KEY ("waMessageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WaMessageReaction"
  ADD CONSTRAINT "WaMessageReaction_sourceWaMessageId_fkey"
  FOREIGN KEY ("sourceWaMessageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WaMessageReaction"
  ADD CONSTRAINT "WaMessageReaction_runtimeBindingId_fkey"
  FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaMessage"
  DROP COLUMN "displayText",
  DROP COLUMN "quotedMsgId";

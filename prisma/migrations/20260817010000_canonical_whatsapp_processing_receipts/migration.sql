WITH normalized AS (
  SELECT
    id,
    regexp_replace(
      "waMsgId",
      '^((true|false)_[^_]+@g[.]us_[^_]+_[^@:]+):[0-9]+@(.+)$',
      '\1@\3'
    ) AS canonical_message_id,
    row_number() OVER (
      PARTITION BY
        "whatsAppAccountId",
        regexp_replace(
          "waMsgId",
          '^((true|false)_[^_]+@g[.]us_[^_]+_[^@:]+):[0-9]+@(.+)$',
          '\1@\3'
        )
      ORDER BY "firstSeenAt", id
    ) AS duplicate_rank
  FROM "WhatsAppAccountProcessingReceipt"
)
DELETE FROM "WhatsAppAccountProcessingReceipt" AS receipt
USING normalized
WHERE receipt.id = normalized.id
  AND normalized.duplicate_rank > 1;

UPDATE "WhatsAppAccountProcessingReceipt"
SET "waMsgId" = regexp_replace(
  "waMsgId",
  '^((true|false)_[^_]+@g[.]us_[^_]+_[^@:]+):[0-9]+@(.+)$',
  '\1@\3'
)
WHERE "waMsgId" <> regexp_replace(
  "waMsgId",
  '^((true|false)_[^_]+@g[.]us_[^_]+_[^@:]+):[0-9]+@(.+)$',
  '\1@\3'
);

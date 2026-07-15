UPDATE "WaMessage"
SET "quotedMsgId" = 'false_' || "chatId" || '_' || "quotedMsgId"
WHERE "quotedMsgId" IS NOT NULL
  AND "quotedMsgId" !~ '^(true|false)_[^_]+_[^_]+(_.+)?$';

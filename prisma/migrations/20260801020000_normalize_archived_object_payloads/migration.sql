-- Convert retained outbound poll captures from the pre-versioned archive shape.
WITH legacy_polls AS (
  SELECT
    message."id",
    message."payloadJson",
    COALESCE(message."payloadJson" ->> 'question', document."bodyText", 'Poll') AS question
  FROM "WaMessage" message
  LEFT JOIN "WaMessageSearchDocument" document ON document."waMessageId" = message."id"
  WHERE message."payloadJson" IS NOT NULL
    AND message."payloadJson" ->> 'version' IS NULL
    AND jsonb_typeof(message."payloadJson" -> 'options') = 'array'
    AND (
      lower(message."messageType") LIKE '%poll%'
      OR message."payloadJson" ? 'allowMultipleAnswers'
    )
), normalized_polls AS (
  SELECT
    legacy."id",
    legacy.question,
    legacy."payloadJson",
    COALESCE(jsonb_agg(
      jsonb_build_object(
        'id', 'legacy:' || option.ordinality::text,
        'name', option.name,
        'ordinal', option.ordinality
      ) ORDER BY option.ordinality
    ) FILTER (WHERE btrim(option.name) <> ''), '[]'::jsonb) AS options
  FROM legacy_polls legacy
  LEFT JOIN LATERAL jsonb_array_elements_text(legacy."payloadJson" -> 'options')
    WITH ORDINALITY AS option(name, ordinality) ON true
  GROUP BY legacy."id", legacy.question, legacy."payloadJson"
)
UPDATE "WaMessage" message
SET "payloadJson" = jsonb_build_object(
  'version', 1,
  'kind', 'poll',
  'poll', jsonb_build_object(
    'question', normalized.question,
    'options', normalized.options,
    'selectableOptionsCount', CASE
      WHEN COALESCE((normalized."payloadJson" ->> 'allowMultipleAnswers')::boolean, false) THEN 0
      ELSE 1
    END,
    'allowAddOption', false,
    'hideParticipantName', false
  )
)
FROM normalized_polls normalized
WHERE message."id" = normalized."id";

-- Convert retained outbound scheduled-event captures from the pre-versioned shape.
UPDATE "WaMessage" message
SET "payloadJson" = jsonb_build_object(
  'version', 1,
  'kind', 'event',
  'event', jsonb_strip_nulls(jsonb_build_object(
    'title', COALESCE(message."payloadJson" ->> 'title', document."bodyText", 'Event'),
    'description', NULLIF(message."payloadJson" ->> 'description', ''),
    'startsAt', NULLIF(message."payloadJson" ->> 'startsAt', ''),
    'endsAt', NULLIF(message."payloadJson" ->> 'endsAt', ''),
    'location', CASE
      WHEN btrim(COALESCE(message."payloadJson" ->> 'location', '')) <> ''
        THEN jsonb_build_object('name', message."payloadJson" ->> 'location')
      ELSE NULL
    END,
    'cancelled', false,
    'extraGuestsAllowed', false
  ))
)
FROM "WaMessageSearchDocument" document
WHERE document."waMessageId" = message."id"
  AND message."payloadJson" IS NOT NULL
  AND message."payloadJson" ->> 'version' IS NULL
  AND message."payloadJson" ? 'title'
  AND message."payloadJson" ? 'startsAt'
  AND lower(message."messageType") LIKE '%event%';

-- Non-versioned provider/debug payloads are deliberately not part of the new
-- semantic contract. Replay can enrich rows whose source object is still
-- available; data already reduced to summary text cannot be reconstructed.
UPDATE "WaMessage"
SET "payloadJson" = NULL
WHERE "payloadJson" IS NOT NULL
  AND NOT (
    "payloadJson" ->> 'version' = '1'
    AND "payloadJson" ->> 'kind' IN ('poll', 'event', 'location', 'contacts', 'interactive_response')
  );

-- Rebuild searchable text for migrated polls and events without changing the
-- concise WhatsApp-like display body.
UPDATE "WaMessageSearchDocument" document
SET "searchText" = concat_ws(E'\n',
  NULLIF(document."bodyText", ''),
  message."payloadJson" #>> '{poll,question}',
  (
    SELECT string_agg(option ->> 'name', E'\n' ORDER BY (option ->> 'ordinal')::integer)
    FROM jsonb_array_elements(COALESCE(message."payloadJson" #> '{poll,options}', '[]'::jsonb)) option
  ),
  message."payloadJson" #>> '{event,title}',
  message."payloadJson" #>> '{event,description}',
  message."payloadJson" #>> '{event,location,name}'
)
FROM "WaMessage" message
WHERE document."waMessageId" = message."id"
  AND message."payloadJson" ->> 'version' = '1'
  AND message."payloadJson" ->> 'kind' IN ('poll', 'event');

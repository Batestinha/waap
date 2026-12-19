import { Prisma, PrismaClient } from '@prisma/client';

type RepairCounts = {
  deletionTargets: number;
  reactionTargets: number;
  separateEdits: number;
  ambiguousTargets: number;
  reactionConflicts: number;
  deletionsUpdated: number;
  reactionsUpdated: number;
};

/** Run with tsx. The default counts candidates; APPLY=1 updates unambiguous targets. */
export async function repairPrivateMessageTargets(db: PrismaClient, apply: boolean): Promise<RepairCounts> {
  return db.$transaction(async tx => {
    const [counts] = await tx.$queryRaw<RepairCounts[]>`
      WITH sources AS (
        SELECT 'deletion' AS kind, r.id, m."runtimeBindingId", m."chatId", r."targetWaMsgId" AS target, NULL::text AS reactor
        FROM "WaMessage" m JOIN "WaMessageReply" r ON r."waMessageId" = m.id
        WHERE m."messageType" = 'message_deleted' AND m.timestamp >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '30 days'
        UNION ALL
        SELECT 'reaction', r.id, r."runtimeBindingId", m."chatId", r."targetWaMsgId", r."reactorWid"
        FROM "WaMessageReaction" r JOIN "WaMessage" m ON m.id = r."sourceWaMessageId"
          AND m."runtimeBindingId" = r."runtimeBindingId"
        WHERE r."reactedAt" >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '30 days'
        UNION ALL
        SELECT 'edit', m.id, m."runtimeBindingId", m."chatId", m."waMsgId", NULL::text
        FROM "WaMessage" m
        WHERE m."archiveObservationKind" = 'update' AND m.timestamp >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '30 days'
      ), candidates AS (
        SELECT s.*, matches."waMsgId" AS corrected, matches.total
        FROM sources s
        CROSS JOIN LATERAL (
          SELECT min(m."waMsgId") AS "waMsgId", count(*) AS total
          FROM "WaMessage" m
          WHERE m."runtimeBindingId" = s."runtimeBindingId" AND m."chatId" = s."chatId"
            AND m."waMsgId" IN (
              'true_' || s."chatId" || '_' || split_part(s.target, '_', 3),
              'false_' || s."chatId" || '_' || split_part(s.target, '_', 3),
              'true_' || regexp_replace(s."chatId", '@c[.]us$', '@s.whatsapp.net') || '_' || split_part(s.target, '_', 3),
              'false_' || regexp_replace(s."chatId", '@c[.]us$', '@s.whatsapp.net') || '_' || split_part(s.target, '_', 3),
              'true_' || regexp_replace(s."chatId", '@s[.]whatsapp[.]net$', '@c.us') || '_' || split_part(s.target, '_', 3),
              'false_' || regexp_replace(s."chatId", '@s[.]whatsapp[.]net$', '@c.us') || '_' || split_part(s.target, '_', 3),
              split_part(s.target, '_', 3)
            )
        ) matches
        WHERE s."chatId" ~ '^[0-9]+@(lid|s[.]whatsapp[.]net|c[.]us)$'
          AND s.target ~ '^(true|false)_[0-9]+@(lid|s[.]whatsapp[.]net|c[.]us)_[^_]+$'
          AND split_part(s.target, '_', 2) <> s."chatId"
          AND matches.total > 0
          AND (s.kind = 'edit' OR NOT EXISTS (
            SELECT 1 FROM "WaMessage" m WHERE m."runtimeBindingId" = s."runtimeBindingId" AND m."waMsgId" = s.target
          ))
      ), reaction_slots AS (
        SELECT c.*,
          count(*) OVER (PARTITION BY c."runtimeBindingId", c.corrected, c.reactor) > 1 OR EXISTS (
            SELECT 1 FROM "WaMessageReaction" r
            WHERE r."runtimeBindingId" = c."runtimeBindingId" AND r."targetWaMsgId" = c.corrected AND r."reactorWid" = c.reactor
          ) AS conflict
        FROM candidates c WHERE c.kind = 'reaction' AND c.total = 1
      ), deletions AS (
        UPDATE "WaMessageReply" r SET "targetWaMsgId" = c.corrected
        FROM candidates c WHERE ${apply}::boolean AND c.kind = 'deletion' AND c.total = 1
          AND r.id = c.id AND r."targetWaMsgId" = c.target
        RETURNING r.id
      ), reactions AS (
        UPDATE "WaMessageReaction" r SET "targetWaMsgId" = c.corrected
        FROM reaction_slots c WHERE ${apply}::boolean AND NOT c.conflict AND r.id = c.id AND r."targetWaMsgId" = c.target
        RETURNING r.id
      )
      SELECT
        (SELECT count(*)::int FROM candidates WHERE kind = 'deletion' AND total = 1) AS "deletionTargets",
        (SELECT count(*)::int FROM reaction_slots WHERE NOT conflict) AS "reactionTargets",
        (SELECT count(*)::int FROM candidates WHERE kind = 'edit') AS "separateEdits",
        (SELECT count(*)::int FROM candidates WHERE kind <> 'edit' AND total > 1) AS "ambiguousTargets",
        (SELECT count(*)::int FROM reaction_slots WHERE conflict) AS "reactionConflicts",
        (SELECT count(*)::int FROM deletions) AS "deletionsUpdated",
        (SELECT count(*)::int FROM reactions) AS "reactionsUpdated"
    `;
    return counts!;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60_000 });
}

if (require.main === module) {
  const db = new PrismaClient();
  repairPrivateMessageTargets(db, process.env.APPLY === '1')
    .then(counts => process.stdout.write(JSON.stringify(counts) + '\n'))
    .catch(() => {
      process.stderr.write('Private message target repair failed.\n');
      process.exitCode = 1;
    })
    .finally(() => db.$disconnect());
}

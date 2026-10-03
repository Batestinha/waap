import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const migrationPath = resolve(
  'prisma/migrations/20260830010000_backfill_whatsmeow_poll_vote_receipts/migration.sql'
);

describe('chat archive durable poll receipt backfill', () => {
  it('reads the dedicated whatsmeow schema and recomputes ambiguity flags', () => {
    const sql = readFileSync(migrationPath, 'utf8');

    expect(sql).toContain("to_regclass('whatsmeow.wabp_poll_vote_history')");
    expect(sql).toContain("table_schema = 'whatsmeow'");
    expect(sql).toContain('FROM whatsmeow.wabp_poll_vote_history AS history');
    expect(sql).toContain('JOIN whatsmeow.wabp_poll_creations AS creation');
    expect(sql).toContain('MIN(history.received_at) AS first_received_at');
    expect(sql).toContain('source_receipts.source_wa_msg_id = archived."sourceWaMsgId"');
    expect(sql).toContain('SET "receiptOrderingReviewRequired" = false');
    expect(sql).toContain('COUNT(*) FILTER (WHERE "receivedAt" IS NULL) > 0');
  });
});

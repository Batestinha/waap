import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeExactSqliteRow } from '../../ops/wabp-backup-restore-rehearsal/scripts/sqlite-row-contract.mjs';

test('normalizes an exact null-prototype SQLite row for strict comparison', () => {
  const row = Object.assign(Object.create(null), {
    id: 'batch-1',
    piwigo_user_id: 42,
    status: 'completed',
  });

  assert.deepEqual(
    normalizeExactSqliteRow(row, ['id', 'piwigo_user_id', 'status'], 'gallery batch'),
    { id: 'batch-1', piwigo_user_id: 42, status: 'completed' },
  );
});

test('rejects missing, extra, and non-row SQLite results', () => {
  assert.throws(
    () => normalizeExactSqliteRow(Object.assign(Object.create(null), { id: 'batch-1' }), ['id', 'status']),
    /fields do not match/u,
  );
  assert.throws(
    () => normalizeExactSqliteRow({ id: 'batch-1', status: 'completed', extra: true }, ['id', 'status']),
    /fields do not match/u,
  );
  assert.throws(
    () => normalizeExactSqliteRow(null, ['id']),
    /must be one SQLite result row/u,
  );
});

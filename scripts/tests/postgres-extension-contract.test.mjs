import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertPostgresExtensionContract,
  normalizePostgresExtensionNames
} from '../lib/postgres-extension-contract.mjs';

test('normalizes absent and present extension contracts deterministically', () => {
  assert.deepEqual(normalizePostgresExtensionNames([]), []);
  assert.deepEqual(
    normalizePostgresExtensionNames(['uuid-ossp', 'pg_trgm']),
    ['pg_trgm', 'uuid-ossp']
  );
  assert.deepEqual(
    assertPostgresExtensionContract(['pg_trgm'], ['pg_trgm']),
    ['pg_trgm']
  );
});

test('fails closed on extension drift or unsafe inventory', () => {
  assert.throws(
    () => assertPostgresExtensionContract(['pg_trgm'], []),
    /extension mismatch/u
  );
  assert.throws(
    () => assertPostgresExtensionContract([], ['pg_trgm']),
    /extension mismatch/u
  );
  assert.throws(
    () => normalizePostgresExtensionNames(['pg_trgm', 'pg_trgm']),
    /duplicate/u
  );
  assert.throws(
    () => normalizePostgresExtensionNames(['pg*']),
    /unsafe or unsupported/u
  );
});

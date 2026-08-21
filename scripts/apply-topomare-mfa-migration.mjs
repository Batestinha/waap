#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';

const MIGRATION_NAME = '20260821010000_topomare_mfa_whatsapp_delivery';
const MIGRATION_FILE = resolve(
  fileURLToPath(new URL('..', import.meta.url)),
  `prisma/migrations/${MIGRATION_NAME}/migration.sql`
);
const OPERATION = 'topomare-mfa-whatsapp-delivery-schema';

const EXPECTED_RECEIPT_COLUMNS = [
  'id', 'whatsAppAccountId', 'purpose', 'fingerprintKeyNamespace',
  'fingerprintKeyId', 'challengeHmac', 'recipientHmac', 'payloadHmac',
  'state', 'claimToken', 'claimExpiresAt', 'providerReceiptHmac',
  'providerAcceptedAt', 'failureCode', 'sentAt', 'createdAt', 'updatedAt'
];
const EXPECTED_RATE_COLUMNS = [
  'id', 'whatsAppAccountId', 'dimension', 'fingerprintKeyNamespace',
  'fingerprintKeyId', 'dimensionHmac', 'windowStartedAt', 'windowExpiresAt',
  'count', 'createdAt', 'updatedAt'
];
const EXPECTED_RECEIPT_CONSTRAINTS = [
  'TopomareMfaWhatsappReceipt_challenge_hmac_check',
  'TopomareMfaWhatsappReceipt_fingerprint_key_id_check',
  'TopomareMfaWhatsappReceipt_fingerprint_namespace_check',
  'TopomareMfaWhatsappReceipt_lifecycle_check',
  'TopomareMfaWhatsappReceipt_payload_hmac_check',
  'TopomareMfaWhatsappReceipt_pkey',
  'TopomareMfaWhatsappReceipt_purpose_check',
  'TopomareMfaWhatsappReceipt_recipient_hmac_check',
  'TopomareMfaWhatsappReceipt_state_check',
  'TopomareMfaWhatsappReceipt_whatsAppAccountId_fkey'
].sort();
const EXPECTED_RATE_CONSTRAINTS = [
  'TopomareMfaWhatsappRateWindow_bounds_check',
  'TopomareMfaWhatsappRateWindow_count_check',
  'TopomareMfaWhatsappRateWindow_dimension_check',
  'TopomareMfaWhatsappRateWindow_dimension_hmac_check',
  'TopomareMfaWhatsappRateWindow_fingerprint_key_id_check',
  'TopomareMfaWhatsappRateWindow_fingerprint_namespace_check',
  'TopomareMfaWhatsappRateWindow_pkey',
  'TopomareMfaWhatsappRateWindow_whatsAppAccountId_fkey'
].sort();
const EXPECTED_RECEIPT_INDEXES = [
  'TopomareMfaReceipt_account_purpose_challenge_key',
  'TopomareMfaWhatsappReceipt_pkey',
  'TopomareMfaWhatsappReceipt_sentAt_idx',
  'TopomareMfaWhatsappReceipt_state_claimExpiresAt_idx',
  'TopomareMfaWhatsappReceipt_whatsAppAccountId_fingerprintKeyId_i'
].sort();
const EXPECTED_RATE_INDEXES = [
  'TopomareMfaRate_account_dimension_window_key',
  'TopomareMfaWhatsappRateWindow_pkey',
  'TopomareMfaWhatsappRateWindow_whatsAppAccountId_fingerprintKeyI',
  'TopomareMfaWhatsappRateWindow_windowExpiresAt_idx'
].sort();

const STATE_QUERY = `
  SELECT
    to_regclass('public."TopomareMfaWhatsappReceipt"') IS NOT NULL AS "receiptExists",
    to_regclass('public."TopomareMfaWhatsappRateWindow"') IS NOT NULL AS "rateExists",
    ARRAY(
      SELECT attribute.attname::text
      FROM pg_attribute AS attribute
      WHERE attribute.attrelid = to_regclass('public."TopomareMfaWhatsappReceipt"')
        AND attribute.attnum > 0 AND NOT attribute.attisdropped
      ORDER BY attribute.attnum
    ) AS "receiptColumns",
    ARRAY(
      SELECT attribute.attname::text
      FROM pg_attribute AS attribute
      WHERE attribute.attrelid = to_regclass('public."TopomareMfaWhatsappRateWindow"')
        AND attribute.attnum > 0 AND NOT attribute.attisdropped
      ORDER BY attribute.attnum
    ) AS "rateColumns",
    ARRAY(
      SELECT constraint_row.conname::text
      FROM pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = to_regclass('public."TopomareMfaWhatsappReceipt"')
      ORDER BY constraint_row.conname
    ) AS "receiptConstraints",
    ARRAY(
      SELECT constraint_row.conname::text
      FROM pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = to_regclass('public."TopomareMfaWhatsappRateWindow"')
      ORDER BY constraint_row.conname
    ) AS "rateConstraints",
    ARRAY(
      SELECT index_row.relname::text
      FROM pg_index AS index_link
      JOIN pg_class AS index_row ON index_row.oid = index_link.indexrelid
      WHERE index_link.indrelid = to_regclass('public."TopomareMfaWhatsappReceipt"')
      ORDER BY index_row.relname
    ) AS "receiptIndexes",
    ARRAY(
      SELECT index_row.relname::text
      FROM pg_index AS index_link
      JOIN pg_class AS index_row ON index_row.oid = index_link.indexrelid
      WHERE index_link.indrelid = to_regclass('public."TopomareMfaWhatsappRateWindow"')
      ORDER BY index_row.relname
    ) AS "rateIndexes"
`;

export function classifyTopomareMfaMigrationState(state) {
  const absent = !state.receiptExists && !state.rateExists
    && state.receiptColumns.length === 0 && state.rateColumns.length === 0
    && state.receiptConstraints.length === 0 && state.rateConstraints.length === 0
    && state.receiptIndexes.length === 0 && state.rateIndexes.length === 0;
  if (absent) return 'absent';
  const exact = state.receiptExists && state.rateExists
    && arraysEqual(state.receiptColumns, EXPECTED_RECEIPT_COLUMNS)
    && arraysEqual(state.rateColumns, EXPECTED_RATE_COLUMNS)
    && arraysEqual(state.receiptConstraints, EXPECTED_RECEIPT_CONSTRAINTS)
    && arraysEqual(state.rateConstraints, EXPECTED_RATE_CONSTRAINTS)
    && arraysEqual(state.receiptIndexes, EXPECTED_RECEIPT_INDEXES)
    && arraysEqual(state.rateIndexes, EXPECTED_RATE_INDEXES);
  return exact ? 'exact-present' : 'drift';
}

export function buildTopomareMfaMigrationPlan(migrationSha256, currentState) {
  if (!/^[a-f0-9]{64}$/u.test(migrationSha256)) {
    throw new Error('invalid migration digest');
  }
  if (!['absent', 'exact-present'].includes(currentState)) {
    throw new Error('MFA migration database state is divergent');
  }
  const body = {
    schemaVersion: 1,
    kind: 'wabp-topomare-mfa-migration-plan',
    operation: OPERATION,
    migrationName: MIGRATION_NAME,
    migrationSha256,
    currentState,
    plannedOutcome: currentState === 'absent' ? 'applied' : 'unchanged'
  };
  return { ...body, planSha256: digestCanonical(body) };
}

async function main() {
  const input = parseArguments(process.argv.slice(2));
  const databaseUrl = process.env.WABP_MFA_POSTGRES_DATABASE_URL?.trim() ?? '';
  assertPrivatePostgresUrl(databaseUrl);
  const migration = await stableReadMigration();
  const migrationSha256 = createHash('sha256').update(migration).digest('hex');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl, log: [] });
  try {
    const initialState = await readState(prisma);
    const plan = buildTopomareMfaMigrationPlan(
      migrationSha256,
      classifyTopomareMfaMigrationState(initialState)
    );
    if (input.mode === 'dry-run') {
      process.stdout.write(`${canonicalJson(plan)}\n`);
      return;
    }
    if (input.expectedPlanSha256 !== plan.planSha256) {
      throw new Error('approved MFA migration plan does not match current state');
    }
    if (plan.currentState === 'absent') {
      const statements = migration.toString('utf8')
        .split(/;\s*(?:\n|$)/u)
        .map((value) => value.trim())
        .filter(Boolean);
      try {
        await prisma.$transaction(async (transaction) => {
          try {
            const lockRows = await transaction.$queryRawUnsafe(
              "SELECT pg_try_advisory_xact_lock(hashtext('topomare-mfa-whatsapp-delivery-schema')) AS locked"
            );
            if (!Array.isArray(lockRows) || lockRows.length !== 1 || lockRows[0]?.locked !== true) {
              throw new Error('lock unavailable');
            }
          } catch {
            throw new Error('MFA migration advisory lock failed');
          }
          let refreshed;
          try {
            refreshed = classifyTopomareMfaMigrationState(await readState(transaction));
          } catch {
            throw new Error('MFA migration transactional state query failed');
          }
          if (refreshed !== 'absent') {
            throw new Error('MFA migration state changed after approval');
          }
          for (let index = 0; index < statements.length; index += 1) {
            try {
              await transaction.$executeRawUnsafe(statements[index]);
            } catch {
              throw new Error(`MFA migration statement ${index + 1} failed`);
            }
          }
        }, { isolationLevel: 'Serializable', maxWait: 5_000, timeout: 30_000 });
      } catch (error) {
        if (error instanceof Error && /^MFA migration (?:advisory lock failed|transactional state query failed|state changed|statement [0-9]+ failed)$/u.test(error.message)) {
          throw error;
        }
        throw new Error('transactional MFA migration apply failed');
      }
    }
    const finalState = classifyTopomareMfaMigrationState(await readState(prisma));
    if (finalState !== 'exact-present') {
      throw new Error('MFA migration post-verification failed');
    }
    const receiptBody = {
      schemaVersion: 1,
      kind: 'wabp-topomare-mfa-migration-receipt',
      operation: OPERATION,
      migrationName: MIGRATION_NAME,
      migrationSha256,
      planSha256: plan.planSha256,
      outcome: plan.plannedOutcome,
      prismaHistoryRecorded: false,
      completedAt: new Date().toISOString()
    };
    process.stdout.write(`${canonicalJson({
      ...receiptBody,
      receiptSha256: digestCanonical(receiptBody)
    })}\n`);
  } finally {
    await prisma.$disconnect();
  }
}

async function readState(prisma) {
  try {
    const rows = await prisma.$queryRawUnsafe(STATE_QUERY);
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('invalid state row');
    return rows[0];
  } catch {
    throw new Error('MFA migration database state query failed');
  }
}

async function stableReadMigration() {
  const handle = await open(MIGRATION_FILE, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > 64 * 1024) {
      throw new Error('unsafe MFA migration source');
    }
    const value = await handle.readFile();
    const after = await handle.stat();
    if (before.dev !== after.dev || before.ino !== after.ino
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error('MFA migration source changed while open');
    }
    return value;
  } finally {
    await handle.close();
  }
}

function parseArguments(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!['--mode', '--expected-plan-sha256'].includes(name) || value === undefined
      || Object.hasOwn(values, name)) {
      throw new Error('invalid MFA migration arguments');
    }
    values[name] = value;
  }
  if (!['dry-run', 'apply'].includes(values['--mode'])) {
    throw new Error('MFA migration mode must be dry-run or apply');
  }
  const expected = values['--expected-plan-sha256'];
  if (values['--mode'] === 'apply' && !/^[a-f0-9]{64}$/u.test(expected ?? '')) {
    throw new Error('apply requires an exact reviewed plan digest');
  }
  if (values['--mode'] === 'dry-run' && expected !== undefined) {
    throw new Error('dry-run does not accept an expected plan digest');
  }
  return { mode: values['--mode'], expectedPlanSha256: expected };
}

function assertPrivatePostgresUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('private MFA PostgreSQL URL is required');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
    || parsed.username === '' || parsed.password === '' || parsed.hostname === ''
    || parsed.pathname === '' || parsed.hash !== '') {
    throw new Error('private MFA PostgreSQL URL is invalid');
  }
}

function arraysEqual(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length
    && actual.every((value, index) => value === expected[index]);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digestCanonical(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    const message = error instanceof Error && /^[A-Za-z0-9 ._-]{1,160}$/u.test(error.message)
      ? `: ${error.message}`
      : '';
    process.stderr.write(`error: Topomare MFA migration command failed${message}\n`);
    process.exitCode = 1;
  });
}

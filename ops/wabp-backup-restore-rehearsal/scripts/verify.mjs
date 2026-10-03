#!/usr/bin/env node

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeHostOwnedEvidenceFile } from './host-evidence-file.mjs';
import { normalizeExactSqliteRow } from './sqlite-row-contract.mjs';

const appRequire = createRequire('/app/package.json');
const { DatabaseSync } = appRequire('node:sqlite');
const { Prisma, PrismaClient } = appRequire('@prisma/client');
const Redis = appRequire('ioredis');
const {
  PrismaPiwigoGalleryCallbackReceiptStore,
  PiwigoGalleryCallbackReplayConflictError
} = await import(pathToFileURL('/app/dist/src/platform/integrations/piwigoGalleryCallback/receiptStore.js').href);
const {
  assertPostgresExtensionContract,
  normalizePostgresExtensionNames
} = await import(pathToFileURL('/app/scripts/lib/postgres-extension-contract.mjs').href);

const expectationsPath = requiredEnv('WABP_REHEARSAL_EXPECTATIONS_PATH');
const expectations = JSON.parse(await readFile(expectationsPath, 'utf8'));
assert.equal(expectations.schemaVersion, 1);
assert.equal(expectations.gitCommit, requiredEnv('WABP_REHEARSAL_GIT_COMMIT'));

const prisma = new PrismaClient();
const redis = new Redis(requiredEnv('REDIS_URL'), {
  enableOfflineQueue: false,
  lazyConnect: true,
  maxRetriesPerRequest: 1
});

try {
  const postgresExtensions = await verifyPostgresExtensions(prisma, expectations.postgresExtensions);
  const platform = await verifyPlatform(prisma, expectations.platform);
  const whatsmeow = await verifyWhatsmeow(prisma, expectations.whatsmeow);
  const redisEvidence = await verifyRedis(redis, expectations.redis);
  const gallery = await verifyGallery(expectations.gallery);
  const files = await verifyFiles(expectations.files);
  const evidence = {
    schemaVersion: 1,
    gitCommit: expectations.gitCommit,
    postgresExtensions,
    platform,
    whatsmeow,
    redis: redisEvidence,
    gallery,
    files
  };
  const outputPath = '/rehearsal-output/restore-verification.json';
  await writeHostOwnedEvidenceFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ verified: true, outputPath, authorities: 7 })}\n`);
} finally {
  await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
}

async function verifyPostgresExtensions(db, expected) {
  const rows = await db.$queryRawUnsafe(
    `SELECT extname
       FROM pg_catalog.pg_extension
      WHERE extname <> 'plpgsql'
      ORDER BY extname`
  );
  const actual = normalizePostgresExtensionNames(
    rows.map((row) => String(row.extname)),
    'Restored PostgreSQL extensions'
  );
  return assertPostgresExtensionContract(expected, actual, 'Restored PostgreSQL');
}

async function verifyPlatform(db, expected) {
  const account = await db.whatsAppAccount.findUnique({
    where: { id: expected.accountId },
    include: { identity: true, sessions: true, runtimeBinding: true }
  });
  assert.ok(account);
  assert.equal(account.identity?.id, expected.identityId);
  assert.equal(account.sessions.length, 1);
  assert.equal(account.sessions[0]?.id, expected.sessionId);
  assert.equal(account.runtimeBinding?.id, expected.runtimeBindingId);

  const link = await db.federatedSubjectLink.findFirst({
    where: {
      issuer: expected.issuer,
      subject: expected.subject,
      identityId: expected.identityId,
      revokedAt: null
    }
  });
  assert.ok(link);
  assert.equal(link.topomareUserId, expected.topomareUserId);

  const processing = await db.whatsAppAccountProcessingReceipt.findUnique({
    where: {
      whatsAppAccountId_waMsgId: {
        whatsAppAccountId: expected.accountId,
        waMsgId: expected.processingMessageId
      }
    }
  });
  assert.ok(processing);
  assert.equal(processing.firstRuntimeBindingId, expected.runtimeBindingId);
  let processingDuplicateRejected = false;
  try {
    await db.whatsAppAccountProcessingReceipt.create({
      data: {
        id: 'processing-receipt-rehearsal-duplicate',
        whatsAppAccountId: expected.accountId,
        waMsgId: expected.processingMessageId,
        chatId: processing.chatId
      }
    });
  } catch (error) {
    processingDuplicateRejected = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
  }
  assert.equal(processingDuplicateRejected, true);

  const callbackStore = new PrismaPiwigoGalleryCallbackReceiptStore(db);
  assert.deepEqual(await callbackStore.claim({
    whatsAppAccountId: expected.accountId,
    eventId: expected.callbackEventId,
    payloadSha256: expected.callbackPayloadSha256
  }), { status: 'PROCESSED' });
  let divergentCallbackRejected = false;
  try {
    await callbackStore.claim({
      whatsAppAccountId: expected.accountId,
      eventId: expected.callbackEventId,
      payloadSha256: 'd'.repeat(64)
    });
  } catch (error) {
    divergentCallbackRejected = error instanceof PiwigoGalleryCallbackReplayConflictError;
  }
  assert.equal(divergentCallbackRejected, true);

  const migrations = await platformMigrations(db);
  assert.deepEqual(migrations, expected.migrations);
  assert.equal(sha256Json(migrations), expected.migrationsSha256);
  const migrationDirectories = (await readdir('/app/prisma/migrations', { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(migrations.map((entry) => entry.name), migrationDirectories);

  return {
    identityBinding: true,
    canonicalProcessingReceipt: true,
    processingDuplicateRejected,
    callbackExactReplay: 'PROCESSED',
    divergentCallbackRejected,
    migrations: migrations.length,
    migrationsSha256: expected.migrationsSha256
  };
}

async function verifyWhatsmeow(db, expected) {
  const evidence = await whatsmeowEvidence(db);
  assert.deepEqual(evidence, expected);
  const replay = await db.$queryRawUnsafe(
    `INSERT INTO whatsmeow.wabp_required_creator_add_receipts (
       account_id, idempotency_key, child_chat_id, creator_identity_id,
       provider_wid, payload_sha256, state, outcome, response_json
     ) VALUES ($1, $2, $3, $4, $5, $6, 'completed', 'invited', '{"accepted":false}'::jsonb)
     ON CONFLICT (account_id, idempotency_key) DO NOTHING
     RETURNING idempotency_key`,
    expected.receipt.account_id,
    expected.receipt.idempotency_key,
    expected.receipt.child_chat_id,
    expected.receipt.creator_identity_id,
    expected.receipt.provider_wid,
    'e'.repeat(64)
  );
  assert.equal(replay.length, 0);
  assert.deepEqual(await whatsmeowEvidence(db), expected);
  return {
    deviceCryptoState: true,
    schemaVersion: expected.version,
    durableIdempotencyReceipt: true,
    divergentReplayDidNotMutate: true
  };
}

async function verifyRedis(client, expected) {
  await client.connect();
  const actual = {
    dbsize: await client.dbsize(),
    idempotency: await client.get('wabp:rehearsal:idempotency'),
    galleryJob: await client.hgetall('wabp:rehearsal:gallery-job'),
    retrySchedule: await client.zrange('wabp:rehearsal:retry-schedule', 0, -1, 'WITHSCORES'),
    cooldown: await client.get('wabp:rehearsal:cooldown')
  };
  assert.deepEqual(actual, expected);
  return { keys: actual.dbsize, contentMatched: true };
}

async function verifyGallery(expected) {
  const databasePath = path.join(requiredEnv('PLUGIN_DATABASE_DIR'), expected.relativeDatabasePath);
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    const integrity = db.prepare('PRAGMA integrity_check').get();
    assert.equal(integrity.integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const migrations = db.prepare('SELECT name FROM _plugin_database_migrations ORDER BY name').all()
      .map((row) => String(row.name));
    assert.deepEqual(migrations, expected.migrations);
    assert.equal(sha256Json(migrations), expected.migrationsSha256);
    const batch = normalizeExactSqliteRow(
      db.prepare(
        'SELECT id, topomare_user_id, piwigo_user_id, status FROM gallery_upload_batches WHERE id = ?'
      ).get(expected.batchId),
      ['id', 'topomare_user_id', 'piwigo_user_id', 'status'],
      'restored Gallery upload batch'
    );
    assert.deepEqual(batch, {
      id: expected.batchId,
      topomare_user_id: expectations.platform.topomareUserId,
      piwigo_user_id: 42,
      status: 'completed'
    });
    const file = normalizeExactSqliteRow(
      db.prepare(
        'SELECT message_id, upload_attempt_id, status FROM gallery_upload_batch_files WHERE batch_id = ?'
      ).get(expected.batchId),
      ['message_id', 'upload_attempt_id', 'status'],
      'restored Gallery upload batch file'
    );
    assert.deepEqual(file, {
      message_id: expected.messageId,
      upload_attempt_id: expected.uploadAttemptId,
      status: 'uploaded'
    });
    let immutableAttemptEnforced = false;
    try {
      db.prepare(
        'UPDATE gallery_upload_batch_files SET upload_attempt_id = ? WHERE batch_id = ? AND message_id = ?'
      ).run('v4:different-rehearsal-attempt-0002', expected.batchId, expected.messageId);
    } catch (error) {
      immutableAttemptEnforced = String(error).includes('idempotency key is immutable');
    }
    assert.equal(immutableAttemptEnforced, true);
    assert.equal(
      db.prepare('SELECT upload_attempt_id FROM gallery_upload_batch_files WHERE batch_id = ?').get(expected.batchId)
        .upload_attempt_id,
      expected.uploadAttemptId
    );
    return {
      integrity: 'ok',
      migrations: migrations.length,
      subjectBinding: true,
      durableUploadAttempt: true,
      immutableAttemptEnforced
    };
  } finally {
    db.close();
  }
}

async function verifyFiles(expectedFiles) {
  const result = [];
  for (const expected of expectedFiles) {
    const metadata = await stat(expected.path);
    const actual = {
      path: expected.path,
      sizeBytes: metadata.size,
      mode: metadata.mode & 0o777,
      sha256: sha256(await readFile(expected.path))
    };
    assert.deepEqual(actual, expected);
    result.push({ path: expected.path, sha256: expected.sha256, mode: expected.mode });
  }
  return result;
}

async function platformMigrations(db) {
  const rows = await db.$queryRawUnsafe(
    `SELECT migration_name, checksum
       FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY migration_name`
  );
  return rows.map((row) => ({ name: String(row.migration_name), checksum: String(row.checksum) }));
}

async function whatsmeowEvidence(db) {
  const [device] = await db.$queryRawUnsafe(
    `SELECT jid, registration_id::text,
            encode(noise_key, 'hex') AS noise_key_hex,
            encode(identity_key, 'hex') AS identity_key_hex
       FROM whatsmeow.whatsmeow_device`
  );
  const [receipt] = await db.$queryRawUnsafe(
    `SELECT account_id, idempotency_key, child_chat_id, creator_identity_id,
            provider_wid, payload_sha256, state, outcome, response_json
       FROM whatsmeow.wabp_required_creator_add_receipts`
  );
  const [version] = await db.$queryRawUnsafe(
    'SELECT version, compat FROM whatsmeow.whatsmeow_version'
  );
  return normalizeJson({ device, receipt, version });
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function normalizeJson(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item));
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function sha256Json(value) {
  return sha256(JSON.stringify(normalizeJson(value)));
}

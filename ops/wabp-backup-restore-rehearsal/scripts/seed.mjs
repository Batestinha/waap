#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { writeHostOwnedEvidenceFile } from './host-evidence-file.mjs';

const ACCOUNT_ID = 'account-rehearsal';
const IDENTITY_ID = 'identity-rehearsal';
const SESSION_ID = 'session-rehearsal';
const RUNTIME_BINDING_ID = 'runtime-rehearsal';
const TOPOMARE_USER_ID = '00000000-0000-4000-8000-000000000123';
const EVENT_ID = `piwigo-image:${'a'.repeat(64)}`;
const CALLBACK_PAYLOAD_SHA256 = 'b'.repeat(64);
const PROCESSING_MESSAGE_ID = 'false_120363000000000000@g.us_REHEARSAL_MESSAGE@351910000000@s.whatsapp.net';
const GALLERY_PLUGIN_ID = 'official.piwigo-gallery';
const GALLERY_DATABASE = 'gallery';
const GALLERY_MIGRATION_APPROVAL = 'gallery:011_topomare_subject_cutover.sql';

const appRequire = createRequire('/app/package.json');
const { PrismaClient } = appRequire('@prisma/client');
const Redis = appRequire('ioredis');
const {
  createPluginDatabaseRegistry,
  migratePluginDatabases
} = await import(pathToFileURL('/app/dist/src/platform/pluginRuntime/runtime/pluginDatabase.js').href);
const { normalizePostgresExtensionNames } = await import(
  pathToFileURL('/app/scripts/lib/postgres-extension-contract.mjs').href
);

const expectationsPath = requiredEnv('WABP_REHEARSAL_EXPECTATIONS_PATH');
const databaseUrl = requiredEnv('DATABASE_URL');
const whatsmeowUrl = requiredEnv('WA_WHATSMEOW_STORE_DSN');
const redisUrl = requiredEnv('REDIS_URL');
const pluginDatabaseRoot = requiredEnv('PLUGIN_DATABASE_DIR');
const gitCommit = requiredEnv('WABP_REHEARSAL_GIT_COMMIT');

const prisma = new PrismaClient();
const redis = new Redis(redisUrl, {
  enableOfflineQueue: false,
  lazyConnect: true,
  maxRetriesPerRequest: 1
});

try {
  await assertFreshPlatformDatabase(prisma);
  await seedPlatformDatabase(prisma);
  seedWhatsmeowDatabase(whatsmeowUrl);
  const gallery = await seedGalleryDatabase();
  const files = await seedFilesystemAuthorities();
  await seedRedis(redis);

  const migrations = await platformMigrations(prisma);
  const postgresExtensions = await readPostgresExtensions(prisma);
  const whatsmeow = await whatsmeowEvidence(prisma);
  const redisEvidence = await readRedisEvidence(redis);
  const expectation = {
    schemaVersion: 1,
    gitCommit,
    postgresExtensions,
    platform: {
      accountId: ACCOUNT_ID,
      identityId: IDENTITY_ID,
      sessionId: SESSION_ID,
      runtimeBindingId: RUNTIME_BINDING_ID,
      topomareUserId: TOPOMARE_USER_ID,
      issuer: 'https://auth.topomare.de/realms/topomare',
      subject: 'rehearsal-central-subject',
      processingMessageId: PROCESSING_MESSAGE_ID,
      callbackEventId: EVENT_ID,
      callbackPayloadSha256: CALLBACK_PAYLOAD_SHA256,
      migrations,
      migrationsSha256: sha256Json(migrations)
    },
    whatsmeow,
    redis: redisEvidence,
    gallery,
    files
  };
  await mkdir(path.dirname(expectationsPath), { recursive: true });
  await writeHostOwnedEvidenceFile(expectationsPath, `${JSON.stringify(expectation, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ seeded: true, expectationsPath, authorities: 7 })}\n`);
} finally {
  await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
}

async function assertFreshPlatformDatabase(db) {
  const counts = await Promise.all([
    db.whatsAppAccount.count(),
    db.waIdentity.count(),
    db.piwigoGalleryCallbackReceipt.count()
  ]);
  if (counts.some((count) => count !== 0)) {
    throw new Error('Disposable rehearsal refused a non-empty platform database.');
  }
}

async function seedPlatformDatabase(db) {
  const now = new Date('2026-08-18T12:00:00.000Z');
  await db.$executeRawUnsafe('CREATE EXTENSION pg_trgm WITH SCHEMA public');
  await db.waIdentity.create({
    data: {
      id: IDENTITY_ID,
      wid: '351910000000@s.whatsapp.net',
      displayName: 'Restore Rehearsal Owner',
      firstSeenAt: now,
      lastSeenAt: now
    }
  });
  await db.whatsAppAccount.create({
    data: {
      id: ACCOUNT_ID,
      identityId: IDENTITY_ID,
      displayName: 'Restore Rehearsal Account',
      phoneNumber: '+351910000000',
      wid: '351910000000@s.whatsapp.net',
      phoneNumberVerifiedAt: now,
      firstSeenAt: now,
      lastReadyAt: now
    }
  });
  await db.whatsAppSession.create({
    data: {
      id: SESSION_ID,
      whatsAppAccountId: ACCOUNT_ID,
      displayName: 'Restore Rehearsal Session',
      wid: '351910000000:1@s.whatsapp.net',
      role: 'ACTIVE_ROUTED',
      authStrategy: 'local',
      localAuthPath: '/app/data/wwebjs_auth/session-rehearsal',
      state: 'READY',
      readyAt: now
    }
  });
  await db.runtimeBinding.create({
    data: {
      id: RUNTIME_BINDING_ID,
      whatsAppAccountId: ACCOUNT_ID,
      whatsAppSessionId: SESSION_ID,
      displayName: 'Restore Rehearsal Binding',
      appPort: 3200,
      appBaseUrl: 'http://bot:3200',
      firstReadyAt: now,
      lastReadyAt: now
    }
  });
  await db.federatedSubjectLink.create({
    data: {
      issuer: 'https://auth.topomare.de/realms/topomare',
      subject: 'rehearsal-central-subject',
      topomareUserId: TOPOMARE_USER_ID,
      identityId: IDENTITY_ID,
      verifiedAt: now
    }
  });
  await db.whatsAppAccountProcessingReceipt.create({
    data: {
      id: 'processing-receipt-rehearsal',
      whatsAppAccountId: ACCOUNT_ID,
      waMsgId: PROCESSING_MESSAGE_ID,
      chatId: '120363000000000000@g.us',
      firstRuntimeBindingId: RUNTIME_BINDING_ID,
      firstSeenAt: now
    }
  });
  await db.piwigoGalleryCallbackReceipt.create({
    data: {
      id: 'callback-receipt-rehearsal',
      whatsAppAccountId: ACCOUNT_ID,
      eventId: EVENT_ID,
      payloadSha256: CALLBACK_PAYLOAD_SHA256,
      state: 'PROCESSED',
      processedAt: now,
      createdAt: now,
      updatedAt: now
    }
  });
}

async function readPostgresExtensions(db) {
  const rows = await db.$queryRawUnsafe(
    `SELECT extname
       FROM pg_catalog.pg_extension
      WHERE extname <> 'plpgsql'
      ORDER BY extname`
  );
  return normalizePostgresExtensionNames(
    rows.map((row) => String(row.extname)),
    'Rehearsal source PostgreSQL extensions'
  );
}

function seedWhatsmeowDatabase(url) {
  const latestSchema = readFileSyncUtf8(
    '/app/src/platform/transport/whatsmeow/internal/third_party/whatsmeow/store/sqlstore/upgrades/00-latest-schema.sql'
  );
  const sql = `
BEGIN;
CREATE SCHEMA whatsmeow;
SET search_path TO whatsmeow;
${latestSchema}
CREATE TABLE whatsmeow_version (version INTEGER, compat INTEGER);
INSERT INTO whatsmeow_version (version, compat) VALUES (15, 8);

CREATE TABLE wabp_required_creator_add_receipts (
  account_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  child_chat_id TEXT NOT NULL,
  creator_identity_id TEXT,
  provider_wid TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed', 'executing', 'completed')),
  claim_token_sha256 TEXT,
  outcome TEXT CHECK (outcome IN ('added', 'invited', 'action_required')),
  response_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, idempotency_key),
  CHECK (
    (state = 'claimed' AND claim_token_sha256 IS NOT NULL AND outcome IS NULL AND response_json IS NULL)
    OR (state = 'executing' AND claim_token_sha256 IS NULL AND outcome IS NULL AND response_json IS NULL)
    OR (state = 'completed' AND claim_token_sha256 IS NULL AND outcome IS NOT NULL AND response_json IS NOT NULL)
  )
);

INSERT INTO whatsmeow_device (
  jid, registration_id, noise_key, identity_key, signed_pre_key,
  signed_pre_key_id, signed_pre_key_sig, adv_key, adv_details,
  adv_account_sig, adv_account_sig_key, adv_device_sig,
  platform, business_name, push_name
) VALUES (
  '351910000000:1@s.whatsapp.net', 123456,
  decode(repeat('01', 32), 'hex'), decode(repeat('02', 32), 'hex'),
  decode(repeat('03', 32), 'hex'), 17, decode(repeat('04', 64), 'hex'),
  decode('05060708', 'hex'), decode('090a0b0c', 'hex'),
  decode(repeat('0d', 64), 'hex'), decode(repeat('0e', 32), 'hex'),
  decode(repeat('0f', 64), 'hex'), 'rehearsal', '', 'Restore Rehearsal'
);
INSERT INTO whatsmeow_sessions (our_jid, their_id, session)
VALUES ('351910000000:1@s.whatsapp.net', '351920000000.0:0', decode('a1b2c3d4', 'hex'));
INSERT INTO wabp_required_creator_add_receipts (
  account_id, idempotency_key, child_chat_id, creator_identity_id,
  provider_wid, payload_sha256, state, outcome, response_json
) VALUES (
  '${ACCOUNT_ID}', 'creator-add-rehearsal-v1', '120363000000000001@g.us',
  '${IDENTITY_ID}', '351910000000@s.whatsapp.net', '${'c'.repeat(64)}',
  'completed', 'added', '{"accepted":true}'::jsonb
);
COMMIT;
`;
  run('psql', ['--no-psqlrc', '--set=ON_ERROR_STOP=1', '--dbname', postgresConnectionUrl(url)], sql);
}

async function seedGalleryDatabase() {
  const packageDir = '/app/src/plugins/official/piwigo-gallery';
  const declarations = [{
    name: GALLERY_DATABASE,
    engine: 'sqlite',
    scope: 'account',
    migrations: 'migrations/gallery',
    operatorMigrations: ['011_topomare_subject_cutover.sql']
  }];
  await migratePluginDatabases({
    rootDir: pluginDatabaseRoot,
    whatsAppAccountId: ACCOUNT_ID,
    pluginId: GALLERY_PLUGIN_ID,
    declarations,
    packageDir,
    operatorMigrationApprovals: [GALLERY_MIGRATION_APPROVAL]
  });
  const registry = createPluginDatabaseRegistry({
    rootDir: pluginDatabaseRoot,
    whatsAppAccountId: ACCOUNT_ID,
    pluginId: GALLERY_PLUGIN_ID,
    declarations
  });
  const db = registry.open(GALLERY_DATABASE);
  const timestamp = '2026-08-18T12:00:00.000Z';
  try {
    db.run(
      `INSERT INTO gallery_upload_batches (
        id, status, scope_id, group_id, group_wid, chat_id, collection_chat_id,
        actor_wid, actor_identity_id, topomare_user_id, piwigo_user_id,
        actor_label, onde, quando, with_user_ids_json, source_kind,
        source_ref, source_snapshot_json, accepted_extensions_json,
        max_file_bytes, auto_finalize_minutes, created_at, updated_at,
        auto_finalize_at, last_accepted_at, deadline_generation, version,
        finalization_claim_id, finalization_claimed_at, finalization_claim_expires_at,
        album_label, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'gallery-batch-rehearsal', 'completed', 'scope-rockdev', 'group-rehearsal',
      '120363000000000000@g.us', '120363000000000000@g.us', '120363000000000000@g.us',
      '351910000000@s.whatsapp.net', IDENTITY_ID, TOPOMARE_USER_ID, 42,
      'Restore Rehearsal Owner', 'Coast', '2026-08-18', '[]', 'manual',
      null, null, '["jpg"]', 10_000_000, 10, timestamp, timestamp,
      timestamp, timestamp, 1, 3, null, null, null, 'Restore Rehearsal Album', null
    );
    db.run(
      `INSERT INTO gallery_upload_batch_files (
        batch_id, media_id, message_id, filename, mime_type, size_bytes, status,
        image_id, url, accepted_at, upload_attempt_id, upload_started_at,
        uploaded_at, upload_retry_count, upload_next_retry_at, upload_last_error,
        failure_code, failed_at, cleanup_pending, cleanup_completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'gallery-batch-rehearsal', 'gallery-media-rehearsal', 'gallery-message-rehearsal',
      'coast-original.jpg', 'image/jpeg', 256, 'uploaded', 91,
      'https://gallery.example.invalid/i/91', timestamp,
      'v4:rehearsal-upload-attempt-0001', timestamp, timestamp,
      0, null, null, null, null, 0, timestamp
    );
    const migrations = db.all('SELECT name FROM _plugin_database_migrations ORDER BY name')
      .map((row) => String(row.name));
    return {
      relativeDatabasePath: `${ACCOUNT_ID}/${GALLERY_PLUGIN_ID}/${GALLERY_DATABASE}.sqlite`,
      migrations,
      migrationsSha256: sha256Json(migrations),
      batchId: 'gallery-batch-rehearsal',
      messageId: 'gallery-message-rehearsal',
      uploadAttemptId: 'v4:rehearsal-upload-attempt-0001',
      mediaRelativePath: 'gallery/account-rehearsal/coast-original.jpg'
    };
  } finally {
    registry.closeAll();
  }
}

async function seedFilesystemAuthorities() {
  const fixtures = [
    ['/app/data/wwebjs_auth/session-rehearsal/Default/Local Storage/session.json', '{"owner":"wwebjs-rehearsal"}\n', 0o600],
    ['/app/data/baileys_auth/session-rehearsal/creds.json', '{"owner":"baileys-rehearsal"}\n', 0o600],
    ['/app/data/operator-console-whatsapp-web/Default/Cookies', 'operator-browser-cookie-rehearsal\n', 0o600],
    ['/app/data/media-storage/gallery/account-rehearsal/coast-original.jpg', Buffer.from(Array.from({ length: 256 }, (_, index) => index)), 0o640],
    ['/app/data/plugin-installations/official.piwigo-gallery/package.json', '{"id":"official.piwigo-gallery","version":"0.17.0"}\n', 0o640],
    ['/runtime-bindings/runtime-rehearsal.json', '{"schemaVersion":"topomare.wabp.runtime-binding.v1","runtimeBindingId":"runtime-rehearsal"}\n', 0o600]
  ];
  const evidence = [];
  for (const [filePath, content, mode] of fixtures) {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFile(filePath, content, { mode });
    await chmod(filePath, mode);
    const metadata = await stat(filePath);
    evidence.push({
      path: filePath,
      sizeBytes: metadata.size,
      mode: metadata.mode & 0o777,
      sha256: sha256(await readFile(filePath))
    });
  }
  return evidence;
}

async function seedRedis(client) {
  await client.connect();
  if (await client.dbsize() !== 0) throw new Error('Disposable rehearsal refused non-empty Redis.');
  const transaction = client.multi();
  transaction.set('wabp:rehearsal:idempotency', 'callback-processed');
  transaction.hset('wabp:rehearsal:gallery-job', {
    state: 'completed',
    eventId: EVENT_ID,
    accountId: ACCOUNT_ID
  });
  transaction.zadd('wabp:rehearsal:retry-schedule', 1_776_513_600_000, 'gallery-message-rehearsal');
  transaction.set('wabp:rehearsal:cooldown', '2026-08-18T12:05:00.000Z');
  const results = await transaction.exec();
  if (!results || results.some(([error]) => error)) throw new Error('Unable to seed Redis rehearsal state.');
  await client.save();
}

async function readRedisEvidence(client) {
  return {
    dbsize: await client.dbsize(),
    idempotency: await client.get('wabp:rehearsal:idempotency'),
    galleryJob: await client.hgetall('wabp:rehearsal:gallery-job'),
    retrySchedule: await client.zrange('wabp:rehearsal:retry-schedule', 0, -1, 'WITHSCORES'),
    cooldown: await client.get('wabp:rehearsal:cooldown')
  };
}

async function platformMigrations(db) {
  const rows = await db.$queryRawUnsafe(
    `SELECT migration_name, checksum
       FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY migration_name`
  );
  return rows.map((row) => ({
    name: String(row.migration_name),
    checksum: String(row.checksum)
  }));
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

function postgresConnectionUrl(value) {
  const url = new URL(value);
  url.searchParams.delete('schema');
  if (!url.searchParams.has('sslmode')) url.searchParams.set('sslmode', 'disable');
  return url.toString();
}

function run(command, args, input) {
  const result = spawnSync(command, args, {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${String(result.stderr || '').trim()}`);
  }
}

function readFileSyncUtf8(filePath) {
  return appRequire('node:fs').readFileSync(filePath, 'utf8');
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

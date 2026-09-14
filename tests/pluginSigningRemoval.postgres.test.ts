import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';

const databaseUrl = process.env.WABP_PLUGIN_ADOPTION_POSTGRES_TEST_DATABASE_URL?.trim();

(databaseUrl ? describe : describe.skip)('removing plugin signing from existing installations', () => {
  it('preserves packages and custom data while removing obsolete source kinds, columns, and key settings', async () => {
    const url = new URL(databaseUrl!);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        !/^\/wabp_plugin_adoption_test(?:_[a-z0-9]+)?$/.test(url.pathname)) {
      throw new Error('A dedicated loopback plugin-adoption test database is required');
    }
    const schema = `signing_removal_${randomUUID().replaceAll('-', '')}`;
    const admin = new PrismaClient({ datasourceUrl: databaseUrl! });
    const sql = (input: string) => execFileSync('psql', ['--no-psqlrc', '--set=ON_ERROR_STOP=1', '--quiet'], {
      input, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGDATABASE: url.pathname.slice(1),
        PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
        PGCONNECT_TIMEOUT: '5', PGOPTIONS: `-c search_path=${schema}` }
    });
    let db: PrismaClient | undefined;
    try {
      await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
      sql(`
        CREATE TYPE "PluginSourceKind" AS ENUM ('BUNDLED', 'DIRECTORY', 'ARCHIVE', 'SIGNED_BUNDLE', 'NPM', 'GIT');
        CREATE TABLE "PluginInstallation" (id text PRIMARY KEY, "sourceKind" "PluginSourceKind", version text,
          "installedPath" text, "checksumSha256" text, "signatureJson" jsonb, "signerKeyId" text, "dataVersion" text);
        CREATE TABLE "PluginDefinition" (id text PRIMARY KEY, "signatureJson" jsonb, "checksumSha256" text);
        CREATE TABLE "PluginInstance" (id text PRIMARY KEY, enabled boolean, "configJson" jsonb);
        CREATE TABLE "RuntimeSetting" (key text PRIMARY KEY, "valueJson" jsonb);
        CREATE TABLE "BotSetting" (key text PRIMARY KEY, "valueJson" jsonb);
        CREATE TABLE "RuntimeBindingConfig" (id text PRIMARY KEY, "configJson" jsonb, "updatedAt" timestamptz);
        INSERT INTO "PluginInstallation" VALUES
          ('retained', 'SIGNED_BUNDLE', '1.2.3', '/persistent/existing-package', repeat('a', 64), '{"old":"signature"}', 'retired-key', '8'),
          ('ordinary', 'ARCHIVE', '4.5.6', '/persistent/ordinary-package', repeat('b', 64), null, null, '12');
        INSERT INTO "PluginDefinition" VALUES ('retained', '{"old":"signature"}', repeat('a', 64));
        INSERT INTO "PluginInstance" VALUES ('scope-config', true, '{"custom":{"keep":[false,0,"prose"]}}');
        INSERT INTO "RuntimeSetting" VALUES ('PLUGIN_TRUSTED_PUBLIC_KEYS_JSON', '["old-key"]'), ('KEEP', '{"value":7}');
        INSERT INTO "BotSetting" VALUES ('PLUGIN_TRUSTED_PUBLIC_KEYS_JSON', '["old-key"]'), ('KEEP', '{"value":8}');
        INSERT INTO "RuntimeBindingConfig" VALUES ('binding', '{"PLUGIN_TRUSTED_PUBLIC_KEYS_JSON":"old-key","KEEP":9}', now());
      `);
      url.searchParams.set('schema', schema);
      db = new PrismaClient({ datasourceUrl: url.toString() });
      const before = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
        'SELECT id, version, "installedPath", "checksumSha256", "dataVersion" FROM "PluginInstallation" ORDER BY id');
      const instances = await db.$queryRawUnsafe('SELECT * FROM "PluginInstance"');
      sql(readFileSync('prisma/migrations/20260914220000_remove_plugin_signing/migration.sql', 'utf8'));
      expect(await db.$queryRawUnsafe('SELECT id, version, "installedPath", "checksumSha256", "dataVersion" FROM "PluginInstallation" ORDER BY id'))
        .toEqual(before);
      expect(await db.$queryRawUnsafe('SELECT * FROM "PluginInstance"')).toEqual(instances);
      expect(await db.$queryRawUnsafe('SELECT DISTINCT "sourceKind"::text AS kind FROM "PluginInstallation"')).toEqual([{ kind: 'ARCHIVE' }]);
      expect(await db.$queryRawUnsafe('SELECT * FROM "RuntimeSetting"')).toEqual([{ key: 'KEEP', valueJson: { value: 7 } }]);
      expect(await db.$queryRawUnsafe('SELECT * FROM "BotSetting"')).toEqual([{ key: 'KEEP', valueJson: { value: 8 } }]);
      expect(await db.$queryRawUnsafe('SELECT "configJson" FROM "RuntimeBindingConfig"')).toEqual([{ configJson: { KEEP: 9 } }]);
      const columns = await db.$queryRawUnsafe<Array<{ column_name: string }>>(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = $1', schema);
      expect(columns.map(row => row.column_name)).not.toContain('signatureJson');
      expect(columns.map(row => row.column_name)).not.toContain('signerKeyId');
    } finally {
      await db?.$disconnect();
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  }, 120_000);
});

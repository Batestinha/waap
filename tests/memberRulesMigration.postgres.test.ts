import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import type { PluginManifest } from '../packages/plugin-sdk/src/manifest';
import { migrateMemberRules } from '../src/platform/pluginRuntime/manager/memberRulesMigration';

const url = process.env.WABP_MEMBER_RULES_TEST_DATABASE_URL;
const onb = { pluginId: 'official.onboarding', commands: [] } as unknown as PluginManifest;
// The rules provider is official.admin-assistant since the plugin ID rename; its service keeps the old name.
const admin = { pluginId: 'official.admin-assistant', services: [{ serviceId: 'official.community-admin.rules.v1' }] } as PluginManifest;

describe.skipIf(!url)('migration of scoped Onboarding wording', () => {
  it('preserves absent, empty and conflicting local overrides across staged upgrades and retries', async () => {
    const schema = 'rules_' + randomUUID().replaceAll('-', '');
    const owner = new PrismaClient({ datasourceUrl: url! });
    const scoped = new URL(url!);
    scoped.searchParams.set('schema', schema);
    const db = new PrismaClient({ datasourceUrl: scoped.href });
    try {
      await owner.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
      await db.$executeRawUnsafe('CREATE TABLE "BotProfile" (id text PRIMARY KEY, "whatsAppAccountId" text)');
      await db.$executeRawUnsafe('CREATE TABLE "UnitProfile" ("profileId" text PRIMARY KEY, "unitId" text, retired boolean DEFAULT false)');
      await db.$executeRawUnsafe(`CREATE TABLE "PluginInstance" (id text PRIMARY KEY, "pluginId" text, "botProfileId" text,
        enabled boolean DEFAULT false, "configJson" jsonb, "createdAt" timestamp DEFAULT now(), "updatedAt" timestamp DEFAULT now(), UNIQUE ("pluginId","botProfileId"))`);
      await db.$executeRawUnsafe(`CREATE TABLE "PluginDataRecord" (id text PRIMARY KEY, "pluginId" text, "unitId" text,
        key text, "valueJson" jsonb, "createdAt" timestamp DEFAULT now(), "updatedAt" timestamp DEFAULT now(), UNIQUE ("pluginId","unitId",key))`);
      for (const [scope, rules] of Object.entries({ parent: { text: 'Be kind.' }, empty: { text: '' }, inherit: null, conflict: { text: 'Old rule.' }, unrelated: { text: 'Other account.' } })) {
        await db.$executeRaw`INSERT INTO "BotProfile" VALUES (${scope}, ${scope === 'unrelated' ? 'other' : 'account'})`;
        await db.$executeRaw`INSERT INTO "UnitProfile" ("profileId","unitId") VALUES (${scope}, ${"unit-" + (scope === "unrelated" ? "other" : "shared")})`;
        await db.pluginInstance.create({ data: { botProfileId: scope, pluginId: onb.pluginId, enabled: true,
          configJson: { greeting: 'Hello', ...(rules ? { rules } : {}) } } });
      }
      const existing = [{ id: 'admin', text: 'Current rule.', checks: [] }];
      await db.pluginInstance.create({ data: { botProfileId: 'conflict', pluginId: admin.pluginId, enabled: true, configJson: { rulebook: existing } } });
      await migrateMemberRules(db, 'account', [onb]);
      expect(await db.pluginDataRecord.count()).toBe(3);
      await Promise.all([migrateMemberRules(db, 'account', [onb, admin]), migrateMemberRules(db, 'account', [onb, admin])]);
      const get = (unitId: string, pluginId: string) => db.pluginInstance.findUnique({ where: { pluginId_botProfileId: { pluginId, botProfileId: unitId } } });
      expect(await get('parent', admin.pluginId)).toMatchObject({ enabled: false, configJson: { rulebook: [{ id: 'onboarding', text: 'Be kind.', checks: [] }] } });
      expect((await get('empty', admin.pluginId))?.configJson).toEqual({ rulebook: [] });
      expect(await get('inherit', admin.pluginId)).toBeNull();
      expect(await get('conflict', admin.pluginId)).toMatchObject({ enabled: true, configJson: { rulebook: existing, legacyRulesForReview: 'Old rule.' } });
      expect((await get('parent', onb.pluginId))?.configJson).toEqual({ greeting: 'Hello' });
      expect((await get('unrelated', onb.pluginId))?.configJson).toMatchObject({ rules: { text: 'Other account.' } });
      expect(await db.pluginDataRecord.count({ where: { valueJson: { path: ['pending'], equals: true } } })).toBe(0);
    } finally {
      await db.$disconnect();
      await owner.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await owner.$disconnect();
    }
  });
});

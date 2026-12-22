import { OfflineUpdateRequired } from '../pluginRuntime/manager/liveUpdate';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { compareSemver } from '../pluginRuntime/semver';
import type { PluginUpdatePolicy, PluginUpdateResult, ReviewedPluginUpdate } from './types';
import type { StorePluginRow } from './pluginStoreService';

const enabledKey = 'plugins.autoUpdate.enabled';
const exemptionPrefix = 'plugins.autoUpdate.exempt.';
const lastRunKey = 'plugins.autoUpdate.lastRun';
const resultSchema = z.object({
  mode: z.enum(['manual', 'automatic']),
  finishedAt: z.string(),
  error: z.string().optional(),
  items: z.array(z.object({
    pluginId: z.string(), version: z.string(),
    status: z.enum(['updated', 'skipped', 'failed']), reason: z.string().optional()
  }))
});
export type CheckPluginUpdate = (id: string, version: string) => Promise<void>;

class SkipUpdate extends Error {}

const reviewSchema = z.object({
  expectedUpdates: z.array(z.object({
    pluginId: z.string().min(1), name: z.string().min(1), from: z.string().min(1),
    to: z.string().min(1), exempt: z.boolean()
  }).strict()).min(1)
}).strict();

export function requireReviewedUpdates(body: unknown): ReviewedPluginUpdate[] {
  const review = reviewSchema.safeParse(body);
  if (!review.success) throw Object.assign(new Error('Refresh the console and review updates before starting a batch.'), { statusCode: 428 });
  return review.data.expectedUpdates;
}

function eligible(row: StorePluginRow) {
  return row.installed && row.updateAvailable && row.latestCompatibleVersion &&
    !row.removalPending && !row.supersededBy && row.installedSourceKind?.toUpperCase() !== 'BUNDLED';
}

// All console processes share this lock. PostgreSQL releases it if its owner disconnects.
// Package lifecycle operations use their usual transactions and retain completed updates on retry.
export function withPluginUpdateLock<T>(db: PrismaClient, run: (assertHeld: () => Promise<void>) => Promise<T>): Promise<T> {
  return db.$transaction(async tx => {
    const [row] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(673027512, 1) AS acquired`;
    if (!row?.acquired) throw Object.assign(new Error('Another plugin update is running.'), { statusCode: 409 });
    return run(async () => { await tx.$queryRaw`SELECT 1`; });
  }, { timeout: 30 * 60_000 });
}

export class PluginUpdates {
  constructor(private readonly db: PrismaClient) {}

  async enabled(): Promise<boolean> {
    const row = await this.db.botSetting.findUnique({ where: { key: enabledKey }, select: { valueJson: true } });
    return row?.valueJson === true;
  }

  async policy(): Promise<PluginUpdatePolicy> {
    const [rows, locks] = await Promise.all([this.db.botSetting.findMany({
      where: { OR: [{ key: { in: [enabledKey, lastRunKey] } }, { key: { startsWith: exemptionPrefix } }] },
      select: { key: true, valueJson: true }, orderBy: { key: 'asc' }
    }), this.db.$queryRaw<{ running: boolean }[]>`SELECT EXISTS (
      SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = 673027512
        AND objid = 1 AND objsubid = 2 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    ) AS running`]);
    const last = resultSchema.safeParse(rows.find(row => row.key === lastRunKey)?.valueJson);
    return {
      running: locks[0]?.running === true,
      enabled: rows.some(row => row.key === enabledKey && row.valueJson === true),
      exemptPluginIds: rows.filter(row => row.key.startsWith(exemptionPrefix) && row.valueJson === true)
        .map(row => row.key.slice(exemptionPrefix.length)),
      lastRun: last.success ? last.data : null
    };
  }

  async configure(value: boolean, pluginId?: string): Promise<PluginUpdatePolicy> {
    const key = pluginId ? exemptionPrefix + pluginId : enabledKey;
    if (pluginId && value) {
      const row = await this.installed(pluginId);
      if (!row || row.sourceKind.toUpperCase() === 'BUNDLED') {
        throw Object.assign(new Error('Choose an installed standalone plugin.'), { statusCode: 400 });
      }
    }
    // Each preference has its own key so edits to different plugins cannot overwrite one another.
    if (value) {
      const existing = await this.db.botSetting.findUnique({ where: { key }, select: { valueJson: true } });
      if (existing?.valueJson !== true) {
        await this.db.botSetting.upsert({ where: { key }, create: { key, valueJson: true }, update: { valueJson: true } });
      }
    } else {
      await this.db.botSetting.deleteMany({ where: { key } });
    }
    return this.policy();
  }

  private installed(pluginId: string) {
    return this.db.pluginInstallation.findFirst({ where: { pluginId, status: 'INSTALLED' },
      select: { version: true, sourceKind: true } });
  }

  private async checkAutomatic(id: string, version: string): Promise<void> {
    const [enabled, exempt, installed] = await Promise.all([
      this.enabled(), this.db.botSetting.findUnique({ where: { key: exemptionPrefix + id }, select: { valueJson: true } }),
      this.installed(id)
    ]);
    if (!enabled) throw new SkipUpdate('Automatic updates were switched off.');
    if (exempt?.valueJson === true) throw new SkipUpdate(`${id} is exempt from automatic updates.`);
    if (!installed || installed.sourceKind.toUpperCase() === 'BUNDLED' || compareSemver(version, installed.version) < 0) {
      throw new SkipUpdate(`${id} requires a manual installation or version change.`);
    }
  }

  async preview(candidates: () => Promise<StorePluginRow[]>): Promise<ReviewedPluginUpdate[]> {
    const rows = await candidates();
    const { exemptPluginIds } = await this.policy();
    return rows.filter(eligible).map(row => {
      if (!row.installedVersion) throw new Error('Cannot review an update without the installed version.');
      return { pluginId: row.pluginId, name: row.name || row.pluginId, from: row.installedVersion,
        to: row.latestCompatibleVersion!, exempt: exemptPluginIds.includes(row.pluginId) };
    }).sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  async run(mode: PluginUpdateResult['mode'], candidates: () => Promise<StorePluginRow[]>,
    apply: (id: string, version: string, check: CheckPluginUpdate) => Promise<unknown>,
    started?: () => void, expected?: ReviewedPluginUpdate[]): Promise<PluginUpdateResult> {
    return withPluginUpdateLock(this.db, async assertHeld => {
      // Reject before acknowledging the job or replacing the previous batch result.
      let reviewed: ReviewedPluginUpdate[] | undefined;
      if (mode === 'manual') {
        const snapshot = requireReviewedUpdates({ expectedUpdates: expected });
        reviewed = await this.preview(candidates);
        if (JSON.stringify(reviewed) !== JSON.stringify(snapshot)) {
          throw Object.assign(new Error('Available updates changed. Review the new list before continuing.'), { statusCode: 409 });
        }
        await assertHeld();
      }
      started?.();
      const items: PluginUpdateResult['items'] = [];
      let offlineUpgrade = false;
      let failure: string | undefined;
      try {
        if (mode === 'manual' || await this.enabled()) {
          const rows = reviewed ?? (await candidates()).filter(eligible).map(row => ({
            pluginId: row.pluginId, from: row.installedVersion, to: row.latestCompatibleVersion!
          }));
          const check: CheckPluginUpdate = async (id, version) => {
            await assertHeld();
            if (mode === 'automatic') await this.checkAutomatic(id, version);
            else {
              const item = reviewed?.find(row => row.pluginId === id);
              const current = await this.installed(id);
              if (!item || item.to !== version || item.from !== current?.version || current.sourceKind.toUpperCase() === 'BUNDLED') {
                throw new SkipUpdate('The installed package changed after review.');
              }
            }
          };
          for (const row of rows) {
            const pluginId = row.pluginId, version = row.to;
            try {
              const installed = await this.installed(pluginId);
              if (!installed || compareSemver(installed.version, version) >= 0) {
                items.push({ pluginId, version, status: 'skipped', reason: installed ? 'Already up to date.' : 'No longer installed.' });
                continue;
              }
              await check(pluginId, version);
              await apply(pluginId, version, check);
              items.push({ pluginId, version, status: 'updated' });
            } catch (error) {
              offlineUpgrade ||= error instanceof OfflineUpdateRequired;
              items.push({ pluginId, version, status: error instanceof SkipUpdate || error instanceof OfflineUpdateRequired ? 'skipped' : 'failed',
                reason: error instanceof Error ? error.message : 'Update failed.' });
            }
          }
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : 'Could not check for updates.';
      }
      const result = { mode, finishedAt: new Date().toISOString(), items, ...(failure ? { error: failure } : {}) };
      if (mode === 'manual' || offlineUpgrade || failure || items.some(item => item.status !== 'skipped')) {
        const valueJson = result as Prisma.InputJsonObject;
        await this.db.botSetting.upsert({ where: { key: lastRunKey }, create: { key: lastRunKey, valueJson }, update: { valueJson } });
      }
      return result;
    });
  }
}

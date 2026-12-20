import { currentInvocationUnitId, currentScopeClockContext } from '../../governance/scopes/scopeClockContext';
import type { PluginDataStoreRecord, PluginDataStore } from '../../../../packages/plugin-sdk/src/data-store';
export type { PluginDataStoreRecord, PluginDataStore } from '../../../../packages/plugin-sdk/src/data-store';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';

export interface PrismaPluginDataStoreAccountBinding {
  whatsAppAccountId: string;
}

export class PrismaPluginDataStore implements PluginDataStore {
  get unitId() { return currentInvocationUnitId(); }
  get profileId() {
    const unit = this.unitId;
    return unit ? currentScopeClockContext(unit).botProfileId : undefined;
  }

  constructor(
    private readonly pluginId: string,
    private readonly db: PrismaClient = prisma,
    private readonly accountBinding?: PrismaPluginDataStoreAccountBinding | undefined
  ) {}

  async get<T = unknown>(key: string, unitId?: string | undefined): Promise<T | undefined> {
    const record = await this.db.pluginDataRecord.findFirst({
      where: {
        pluginId: this.pluginId,
        key,
        unitId: unitId ?? null
      }
    });
    return record?.valueJson as T | undefined;
  }

  async list(): Promise<PluginDataStoreRecord[]> {
    const accountUnitIds = await this.accountUnitIds();
    const rows = await this.db.pluginDataRecord.findMany({
      where: accountUnitIds === undefined
        ? { pluginId: this.pluginId }
        : {
            pluginId: this.pluginId,
            OR: [
              { unitId: null },
              ...(accountUnitIds.length > 0 ? [{ unitId: { in: accountUnitIds } }] : [])
            ]
          },
      select: {
        id: true,
        unitId: true,
        key: true,
        valueJson: true
      },
      orderBy: { id: 'asc' }
    });
    return rows;
  }

  async accountUnitIds(): Promise<string[] | undefined> {
    if (!this.accountBinding) {
      return undefined;
    }
    const links = await this.db.chatProfile.findMany({
      where: { botProfile: { whatsAppAccountId: this.accountBinding.whatsAppAccountId } },
      select: { group: { select: { chatId: true } } }
    });
    const memberships = await this.db.unitChat.findMany({
      where: { chatId: { in: links.map(link => link.group.chatId) } },
      select: { unitId: true }, distinct: ['unitId'], orderBy: { unitId: 'asc' }
    });
    return memberships.map(row => row.unitId);
  }

  async compareAndSet(key: string, expected: unknown, value: unknown, unitId?: string): Promise<boolean> {
    return this.db.$transaction(async tx => {
      const where = { pluginId: this.pluginId, key, unitId: unitId ?? null };
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${JSON.stringify(where)}))`;
      const data = { valueJson: value as Prisma.InputJsonValue };
      if (expected === undefined) {
        if (await tx.pluginDataRecord.findFirst({ where, select: { id: true } })) return false;
        await tx.pluginDataRecord.create({ data: { ...where, ...data } });
        return true;
      }
      const result = await tx.pluginDataRecord.updateMany({
        where: { ...where, valueJson: { equals: expected as Prisma.InputJsonValue } }, data
      });
      if (result.count > 1) throw new Error('Ambiguous plugin data key.');
      return result.count === 1;
    });
  }

  async set(key: string, value: unknown, unitId?: string | undefined): Promise<void> {
    const existing = await this.db.pluginDataRecord.findFirst({
      where: {
        pluginId: this.pluginId,
        key,
        unitId: unitId ?? null
      }
    });
    if (existing) {
      await this.db.pluginDataRecord.update({
        where: { id: existing.id },
        data: { valueJson: value as Prisma.InputJsonValue }
      });
      return;
    }
    await this.db.pluginDataRecord.create({
      data: {
        pluginId: this.pluginId,
        unitId: unitId ?? null,
        key,
        valueJson: value as Prisma.InputJsonValue
      }
    });
  }

  async delete(key: string, unitId?: string | undefined): Promise<number> {
    const deleted = await this.db.pluginDataRecord.deleteMany({
      where: {
        pluginId: this.pluginId,
        key,
        unitId: unitId ?? null
      }
    });
    return deleted.count;
  }
}

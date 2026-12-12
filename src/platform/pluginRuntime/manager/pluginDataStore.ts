import type { PluginDataStoreRecord, PluginDataStore } from '../../../../packages/plugin-sdk/src/data-store';
export type { PluginDataStoreRecord, PluginDataStore } from '../../../../packages/plugin-sdk/src/data-store';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';

export interface PrismaPluginDataStoreAccountBinding {
  whatsAppAccountId: string;
}

export class PrismaPluginDataStore implements PluginDataStore {
  constructor(
    private readonly pluginId: string,
    private readonly db: PrismaClient = prisma,
    private readonly accountBinding?: PrismaPluginDataStoreAccountBinding | undefined
  ) {}

  async get<T = unknown>(key: string, scopeId?: string | undefined): Promise<T | undefined> {
    const record = await this.db.pluginDataRecord.findFirst({
      where: {
        pluginId: this.pluginId,
        key,
        scopeId: scopeId ?? null
      }
    });
    return record?.valueJson as T | undefined;
  }

  async list(): Promise<PluginDataStoreRecord[]> {
    const accountScopeIds = await this.accountScopeIds();
    return this.db.pluginDataRecord.findMany({
      where: accountScopeIds === undefined
        ? { pluginId: this.pluginId }
        : {
            pluginId: this.pluginId,
            OR: [
              { scopeId: null },
              ...(accountScopeIds.length > 0 ? [{ scopeId: { in: accountScopeIds } }] : [])
            ]
          },
      select: {
        id: true,
        scopeId: true,
        key: true,
        valueJson: true
      },
      orderBy: { id: 'asc' }
    });
  }

  async accountScopeIds(): Promise<string[] | undefined> {
    if (!this.accountBinding) {
      return undefined;
    }
    const scopes = await this.db.botProfile.findMany({
      where: { whatsAppAccountId: this.accountBinding.whatsAppAccountId },
      select: { id: true },
      orderBy: { id: 'asc' }
    });
    return scopes.map((scope) => scope.id);
  }

  async compareAndSet(key: string, expected: unknown, value: unknown, scopeId?: string): Promise<boolean> {
    return this.db.$transaction(async tx => {
      const where = { pluginId: this.pluginId, key, scopeId: scopeId ?? null };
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

  async set(key: string, value: unknown, scopeId?: string | undefined): Promise<void> {
    const existing = await this.db.pluginDataRecord.findFirst({
      where: {
        pluginId: this.pluginId,
        key,
        scopeId: scopeId ?? null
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
        scopeId: scopeId ?? null,
        key,
        valueJson: value as Prisma.InputJsonValue
      }
    });
  }

  async delete(key: string, scopeId?: string | undefined): Promise<number> {
    const deleted = await this.db.pluginDataRecord.deleteMany({
      where: {
        pluginId: this.pluginId,
        key,
        scopeId: scopeId ?? null
      }
    });
    return deleted.count;
  }
}

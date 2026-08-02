import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';

export interface PluginDataStoreRecord {
  id: string;
  scopeId: string | null;
  key: string;
  valueJson: unknown;
}

export interface PluginDataStore {
  get<T = unknown>(key: string, scopeId?: string | undefined): Promise<T | undefined>;
  list(): Promise<PluginDataStoreRecord[]>;
  set(key: string, value: unknown, scopeId?: string | undefined): Promise<void>;
  delete(key: string, scopeId?: string | undefined): Promise<number>;
}

export class PrismaPluginDataStore implements PluginDataStore {
  constructor(
    private readonly pluginId: string,
    private readonly db: PrismaClient = prisma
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
    return this.db.pluginDataRecord.findMany({
      where: { pluginId: this.pluginId },
      select: {
        id: true,
        scopeId: true,
        key: true,
        valueJson: true
      },
      orderBy: { id: 'asc' }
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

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
  /**
   * Scope IDs owned by the WhatsApp account bound to this runtime store.
   *
   * Older and in-memory stores may omit this method. Consumers must treat an
   * absent/undefined result as an intentionally unbound, backwards-compatible
   * store rather than as an account with no scopes.
   */
  accountScopeIds?(): Promise<string[] | undefined>;
  set(key: string, value: unknown, scopeId?: string | undefined): Promise<void>;
  delete(key: string, scopeId?: string | undefined): Promise<number>;
}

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
    const scopes = await this.db.scope.findMany({
      where: { whatsAppAccountId: this.accountBinding.whatsAppAccountId },
      select: { id: true },
      orderBy: { id: 'asc' }
    });
    return scopes.map((scope) => scope.id);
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

import type { PrismaClient } from '@prisma/client';
import { usableProfileWhere, usableUnitWhere } from '../governance/units/sharedProfiles';

/** Configuration uses a profile; plugin data belongs to a unit. Account defaults are private to the sender. */
export async function consoleScopeExists(db: Pick<PrismaClient, 'botProfile' | 'unit'>,
  accountId: string, scopeId: string, unit = false): Promise<boolean> {
  const match = unit
    ? await db.unit.findFirst({ where: { id: scopeId, ...usableUnitWhere(accountId) }, select: { id: true } })
    : await db.botProfile.findFirst({ where: { id: scopeId, ...usableProfileWhere(accountId) }, select: { id: true } });
  return Boolean(match);
}

export class PluginConsoleScopeDirectory {
  constructor(private readonly db: Pick<PrismaClient, 'botProfile' | 'unit'>, private readonly accountId: string, private readonly domainId?: string) {}

  async assertScope(scopeId: string): Promise<void> {
    if (!await consoleScopeExists(this.db, this.accountId, scopeId, this.domainId === scopeId)) {
      throw Object.assign(new Error(`Bot Profile not found: ${scopeId}`), { statusCode: 404 });
    }
  }

  async lineage(scopeId: string): Promise<string[]> {
    await this.assertScope(scopeId);
    return [scopeId];
  }

  async descendants(scopeId: string): Promise<string[]> {
    await this.assertScope(scopeId);
    return [scopeId];
  }
}

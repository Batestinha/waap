import type { PrismaClient } from '@prisma/client';
import { usableProfileWhere, usableUnitWhere } from '../governance/units/sharedProfiles';

/** Configuration uses a profile; plugin data belongs to a unit. Account defaults are private to the sender. */
export async function consoleScopeExists(db: Pick<PrismaClient, 'botProfile' | 'unit'>,
  accountId: string, unitId: string, unit = false): Promise<boolean> {
  const match = unit
    ? await db.unit.findFirst({ where: { id: unitId, ...usableUnitWhere(accountId) }, select: { id: true } })
    : await db.botProfile.findFirst({ where: { id: unitId, ...usableProfileWhere(accountId) }, select: { id: true } });
  return Boolean(match);
}

export class PluginConsoleScopeDirectory {
  constructor(private readonly db: Pick<PrismaClient, 'botProfile' | 'unit'>, private readonly accountId: string, private readonly domainId?: string) {}

  async assertScope(unitId: string): Promise<void> {
    if (!await consoleScopeExists(this.db, this.accountId, unitId, this.domainId === unitId)) {
      throw Object.assign(new Error(`Bot Profile not found: ${unitId}`), { statusCode: 404 });
    }
  }

  async lineage(unitId: string): Promise<string[]> {
    await this.assertScope(unitId);
    return [unitId];
  }

  async descendants(unitId: string): Promise<string[]> {
    await this.assertScope(unitId);
    return [unitId];
  }
}

import type { PrismaClient } from '@prisma/client';
import { readProfilesMode, type ProfilesMode } from '../governance/units/unitResolver';
import { usableProfileWhere, usableUnitWhere } from '../governance/units/sharedProfiles';

/**
 * Whether a console operation may name this scope. Until Bot Profiles v2, one of this bot's own profiles; with v2, a
 * profile of the shared library (settings) or a unit (the data plugins keep by scope), never another bot's own
 * defaults or bot-wide level.
 */
export async function consoleScopeExists(db: Pick<PrismaClient, 'botProfile'> & Partial<Pick<PrismaClient, 'unit'>>,
  accountId: string, scopeId: string, v2: boolean): Promise<boolean> {
  if (!v2 || !db.unit) {
    return Boolean(await db.botProfile.findFirst({ where: { id: scopeId, ...usableProfileWhere(accountId, v2) }, select: { id: true } }));
  }
  const [profile, unit] = await Promise.all([
    db.botProfile.findFirst({ where: { id: scopeId, ...usableProfileWhere(accountId, true) }, select: { id: true } }),
    db.unit.findFirst({ where: { id: scopeId, ...usableUnitWhere(accountId) }, select: { id: true } })
  ]);
  return Boolean(profile || unit);
}

export class PluginConsoleScopeDirectory {
  constructor(private readonly db: Pick<PrismaClient, 'botProfile'> & Partial<Pick<PrismaClient, 'unit'>>, private readonly accountId: string,
    // A database without the switch (a test double) reads as v1.
    private readonly profilesMode: () => Promise<ProfilesMode> = () => readProfilesMode(db as unknown as Pick<PrismaClient, 'botSetting'>)) {}

  async assertScope(scopeId: string): Promise<void> {
    if (!await consoleScopeExists(this.db, this.accountId, scopeId, (await this.profilesMode()).v2)) {
      throw Object.assign(new Error(`Bot Profile not found: ${scopeId}`), { statusCode: 404 });
    }
  }

  async lineage(scopeId: string): Promise<string[]> {
    // Bot Profiles v2: a unit has no parents; its data is its own.
    if ((await this.profilesMode()).v2) {
      await this.assertScope(scopeId);
      return [scopeId];
    }
    const lineage: string[] = [];
    const visited = new Set<string>();
    let currentScopeId: string | null = scopeId;
    while (currentScopeId) {
      if (visited.has(currentScopeId)) throw cycle(currentScopeId);
      visited.add(currentScopeId);
      const scope: { id: string; parentScopeId: string | null } | null = await this.db.botProfile.findFirst({
        where: { id: currentScopeId, whatsAppAccountId: this.accountId }, select: { id: true, parentScopeId: true }
      });
      if (!scope) throw Object.assign(new Error(`Bot Profile not found: ${currentScopeId}`), { statusCode: 404 });
      lineage.unshift(scope.id);
      currentScopeId = scope.parentScopeId;
    }
    return lineage;
  }

  async descendants(scopeId: string): Promise<string[]> {
    await this.assertScope(scopeId);
    if ((await this.profilesMode()).v2) return [scopeId];
    const visited = new Set([scopeId]);
    let frontier = [scopeId];
    while (frontier.length) {
      const children = await this.db.botProfile.findMany({
        where: { whatsAppAccountId: this.accountId, parentScopeId: { in: frontier } }, select: { id: true }
      });
      frontier = children.map(scope => scope.id);
      for (const child of frontier) {
        if (visited.has(child)) throw cycle(child);
        visited.add(child);
      }
    }
    return [...visited].sort((left, right) => left.localeCompare(right));
  }
}

function cycle(scopeId: string): Error {
  return Object.assign(new Error(`Bot Profile hierarchy contains a cycle at ${scopeId}`), { statusCode: 409 });
}

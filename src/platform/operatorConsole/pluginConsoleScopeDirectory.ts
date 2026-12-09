import type { PrismaClient } from '@prisma/client';

export class PluginConsoleScopeDirectory {
  constructor(private readonly db: Pick<PrismaClient, 'botProfile'>, private readonly accountId: string) {}

  async assertScope(scopeId: string): Promise<void> {
    const scope = await this.db.botProfile.findFirst({ where: { id: scopeId, whatsAppAccountId: this.accountId }, select: { id: true } });
    if (!scope) throw Object.assign(new Error(`Bot Profile not found: ${scopeId}`), { statusCode: 404 });
  }

  async lineage(scopeId: string): Promise<string[]> {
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

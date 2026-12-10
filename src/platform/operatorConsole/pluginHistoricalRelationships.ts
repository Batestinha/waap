import type { PrismaClient } from '@prisma/client';
import { historicalChatRelationshipsSchema } from '../../../packages/plugin-sdk/src/operator-console-tools';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';

type Fact = { dismantledAt: Date; chatId: string; formerParentChatId: string | null; formerUnitId: string | null; formerRelationOwner: string | null };
type Group = { chatId: string; scopes: Array<{ id: string }> };
type Db = Pick<PrismaClient, 'pluginInstallation' | 'pluginInstance' | 'unit'>;

/** Ask enabled plugins for their interpretation of the visible account's historical facts. */
export async function pluginHistoricalRelationships(db: Db, facts: Fact[], groups: Group[],
  read: (pluginId: string, operation: string, payload: Record<string, unknown>) => Promise<unknown>) {
  if (!facts.length) return [];
  const packages = await db.pluginInstallation.findMany({ where: { status: 'INSTALLED',
    packageManifestJson: { path: ['operatorConsole', 'historicalRelationships', '0', 'id'], string_contains: '' } },
    orderBy: { installedAt: 'desc' }, select: { packageManifestJson: true } });
  if (!packages.length) return [];
  const unitIds = [...new Set(facts.flatMap(fact => fact.formerUnitId ?? []))];
  const roots = new Map((unitIds.length ? await db.unit.findMany({ where: { id: { in: unitIds }, kind: 'COMMUNITY' },
    select: { id: true, rootChatId: true } }) : []).map(unit => [unit.id, unit.rootChatId]));
  const scopes = new Map(groups.map(group => [group.chatId, group.scopes.map(scope => scope.id)]));
  const result: Array<{ pluginId: string; label: string; chatId: string; formerParentId: string }> = [];
  const seen = new Set<string>();
  for (const row of packages) {
    const checked = pluginPackageManifestSchema.safeParse(row.packageManifestJson);
    if (!checked.success || seen.has(checked.data.pluginId)) continue;
    const { pluginId, operatorConsole } = checked.data;
    seen.add(pluginId);
    const byProfile = new Map<string, Array<Fact & { parentId: string }>>();
    for (const fact of facts) {
      const parentId = fact.formerParentChatId ?? roots.get(fact.formerUnitId ?? '');
      if (!parentId || parentId === fact.chatId || !scopes.has(parentId)) continue;
      for (const profile of scopes.get(parentId)!) {
        const batch = byProfile.get(profile) ?? [];
        batch.push({ ...fact, parentId });
        byProfile.set(profile, batch);
      }
    }
    const enabled = await db.pluginInstance.findMany({ where: { pluginId, botProfileId: { in: [...byProfile.keys()] }, enabled: true }, select: { botProfileId: true } });
    for (const { botProfileId } of enabled) for (const declaration of operatorConsole.historicalRelationships ?? []) {
      const all = byProfile.get(botProfileId)!;
      for (let start = 0; start < all.length; start += 200) {
        const batch = all.slice(start, start + 200);
        const response = await read(pluginId, declaration.stateOperation, { scopeId: botProfileId, groups: batch }).catch(() => undefined);
        const parsed = historicalChatRelationshipsSchema.safeParse(response);
        if (!parsed.success) continue;
        const allowed = new Map(batch.map(fact => [fact.chatId, fact.parentId]));
        for (const relation of parsed.data.relationships) if (allowed.get(relation.chatId) === relation.formerParentId) {
          result.push({ pluginId, label: declaration.label, ...relation });
        }
      }
    }
  }
  return result;
}

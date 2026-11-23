import type { PrismaClient } from '@prisma/client';

const INTEGRATION_MANAGER_PLUGIN_ID = 'official.integration-manager';
const SCOPE_MEMBERSHIP_STATE_KEY = 'scope-memberships:v1';

/** Members last published by Integration Manager. This does not ask WhatsApp. */
export async function storedIntegrationScopeMemberIds(
  db: PrismaClient,
  scopeId: string
): Promise<string[] | undefined> {
  const row = await db.pluginDataRecord.findFirst({
    where: { pluginId: INTEGRATION_MANAGER_PLUGIN_ID, scopeId: null, key: SCOPE_MEMBERSHIP_STATE_KEY },
    select: { valueJson: true }
  });
  if (!row || !row.valueJson || typeof row.valueJson !== 'object' || Array.isArray(row.valueJson)) return undefined;
  const scopes = (row.valueJson as { scopes?: unknown }).scopes;
  if (!Array.isArray(scopes)) return undefined;
  const scope = scopes.find((item) =>
    Boolean(item) && typeof item === 'object' && (item as { scopeId?: unknown }).scopeId === scopeId);
  if (!scope || typeof scope !== 'object') return [];
  const memberIdentityIds = (scope as { memberIdentityIds?: unknown }).memberIdentityIds;
  if (!Array.isArray(memberIdentityIds)) return [];
  return memberIdentityIds.filter((identityId): identityId is string => typeof identityId === 'string');
}

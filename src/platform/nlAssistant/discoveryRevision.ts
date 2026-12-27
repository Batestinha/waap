import type { PrismaClient } from '@prisma/client';

/**
 * A single read snapshot of the command guard's authority. Omit observation
 * timestamps that change when the same membership is seen again. Read
 * effective grants using database time so an expiry invalidates without a
 * write. The result contains a hash only and is never sent to the model.
 */
export async function commandDiscoveryRevision(
  db: Pick<PrismaClient, '$queryRaw'>,
  input: { accountId: string; bindingId: string; actorId: string; privateChat: boolean }
): Promise<string> {
  const { accountId, bindingId, actorId, privateChat } = input;
  const result = await db.$queryRaw<{ revision: string }[]>`
    WITH profiles AS MATERIALIZED (
      SELECT id, "parentProfileId", name, kind FROM "BotProfile" WHERE "whatsAppAccountId" = ${accountId}
    ), groups AS MATERIALIZED (
      SELECT id, "chatId", "displayName", "enrollmentStatus", "managementMode"
      FROM "GroupRegistry" WHERE "runtimeBindingId" = ${bindingId}
    ), facts AS (
      SELECT 'profile' category, to_jsonb(s) value FROM profiles s
      UNION ALL SELECT 'group', to_jsonb(g) FROM groups g
      UNION ALL SELECT 'edge', to_jsonb(x) FROM "UnitCoverage" x JOIN profiles s ON s.id = x."botProfileId"
      UNION ALL SELECT 'community', jsonb_build_array(x."groupId", x."linkedParentChatId", x."isCommunity", x."isCommunityAnnounce", x."isHidden")
        FROM "GroupCommunityMetadata" x JOIN groups g ON g.id = x."groupId"
      UNION ALL SELECT 'inherit', jsonb_build_array(x."rootGroupId", x."pluginId", x.enabled)
        FROM "TopologyCoverageGrant" x JOIN groups g ON g.id = x."rootGroupId"
      UNION ALL SELECT 'membership', jsonb_build_array(x.plane, x."sourceKind", x."unitId", x."groupId")
        FROM "IdentityAccessRecord" x WHERE x."runtimeBindingId" = ${bindingId} AND x."identityId" = ${actorId} AND x.active
      UNION ALL SELECT 'restriction', jsonb_build_array(x."pluginId", x.capability, x."unitId", x."allowedGroupIds", x."endsAt")
        FROM "AccessRestriction" x WHERE x."runtimeBindingId" = ${bindingId} AND x."identityId" = ${actorId} AND x.active
        AND (x."endsAt" IS NULL OR x."endsAt" > statement_timestamp())
      UNION ALL SELECT 'account', jsonb_build_array(x."identityId", x.wid) FROM "WhatsAppAccount" x WHERE id = ${accountId}
      UNION ALL SELECT 'identity', jsonb_build_array(x.id, x.wid) FROM "WaIdentity" x
        WHERE x.id = ${actorId}
      UNION ALL SELECT 'alias', jsonb_build_array(x."identityId", x.wid, x.kind, x.source)
        FROM "WaIdentityAlias" x WHERE x."identityId" = ${actorId}
      UNION ALL SELECT 'plugin', jsonb_build_array(x."botProfileId", x."pluginId", x.enabled, x."configJson")
        FROM "PluginInstance" x JOIN profiles s ON s.id = x."botProfileId"
      UNION ALL SELECT 'plugin-member', jsonb_build_array(x."botProfileId", x."pluginId", x."configJson")
        FROM "PluginIdentityConfig" x WHERE x."whatsAppAccountId" = ${accountId} AND x."identityId" = ${actorId}
      UNION ALL SELECT 'package', jsonb_build_array(x."pluginId", x.version, x."checksumSha256", x."trustLevel")
        FROM "PluginInstallation" x WHERE x.status = 'INSTALLED'
      UNION ALL SELECT 'private-group-capabilities', to_jsonb(capability) - 'id' - 'checkedAt'
        FROM groups g JOIN LATERAL (
          SELECT * FROM "GroupCapabilitySnapshot" x WHERE x."groupId" = g.id ORDER BY x."checkedAt" DESC, x.id DESC LIMIT 1
        ) capability ON ${privateChat} AND g."enrollmentStatus" = 'ENROLLED'
    )
    SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(category, value) ORDER BY category, value)::text, 'UTF8')), 'hex') revision
    FROM facts
  `;
  if (!result[0]?.revision) throw new Error('Command discovery authority is unavailable');
  return result[0].revision;
}

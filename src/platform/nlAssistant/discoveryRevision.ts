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
    WITH scopes AS MATERIALIZED (
      SELECT id, "parentScopeId", name, kind FROM "Scope" WHERE "whatsAppAccountId" = ${accountId}
    ), groups AS MATERIALIZED (
      SELECT id, "chatId", "displayName", "enrollmentStatus", "managementMode"
      FROM "GroupRegistry" WHERE "runtimeBindingId" = ${bindingId}
    ), roles AS MATERIALIZED (
      SELECT r."scopeId", r."roleId", r."expiresAt", role.name
      FROM "RoleAssignment" r JOIN scopes s ON s.id = r."scopeId"
      JOIN "Role" role ON role.id = r."roleId"
      WHERE r."identityId" = ${actorId} AND r."revokedAt" IS NULL
        AND (r."expiresAt" IS NULL OR r."expiresAt" > statement_timestamp())
    ), owner AS MATERIALIZED (
      SELECT w.wid FROM "RuntimeBinding" b JOIN "WhatsAppSession" w ON w.id = b."whatsAppSessionId"
      WHERE b.id = ${bindingId}
    ), facts AS (
      SELECT 'scope' category, to_jsonb(s) value FROM scopes s
      UNION ALL SELECT 'group', to_jsonb(g) FROM groups g
      UNION ALL SELECT 'edge', to_jsonb(x) FROM "ScopeGroup" x JOIN scopes s ON s.id = x."scopeId"
      UNION ALL SELECT 'community', jsonb_build_array(x."groupId", x."linkedParentChatId", x."isCommunity", x."isCommunityAnnounce", x."isHidden")
        FROM "GroupCommunityMetadata" x JOIN groups g ON g.id = x."groupId"
      UNION ALL SELECT 'inherit', jsonb_build_array(x."communityGroupId", x.enabled)
        FROM "CommunityInheritancePolicy" x JOIN groups g ON g.id = x."communityGroupId"
      UNION ALL SELECT 'membership', jsonb_build_array(x.plane, x."sourceKind", x."scopeId", x."groupId")
        FROM "IdentityAccessRecord" x WHERE x."runtimeBindingId" = ${bindingId} AND x."identityId" = ${actorId} AND x.active
      UNION ALL SELECT 'restriction', jsonb_build_array(x."pluginId", x.capability, x."scopeId", x."allowedGroupIds", x."endsAt")
        FROM "AccessRestriction" x WHERE x."runtimeBindingId" = ${bindingId} AND x."identityId" = ${actorId} AND x.active
        AND (x."endsAt" IS NULL OR x."endsAt" > statement_timestamp())
      UNION ALL SELECT 'role', to_jsonb(r) FROM roles r
      UNION ALL SELECT 'role-grant', jsonb_build_array(x."roleId", x."permissionId", x.effect)
        FROM "RolePermission" x JOIN (SELECT DISTINCT "roleId" FROM roles) r ON r."roleId" = x."roleId"
      UNION ALL SELECT 'override', jsonb_build_array(x."scopeId", x."permissionId", x.effect, x."expiresAt")
        FROM "PermissionOverride" x JOIN scopes s ON s.id = x."scopeId"
        WHERE x."identityId" = ${actorId} AND (x."expiresAt" IS NULL OR x."expiresAt" > statement_timestamp())
      UNION ALL SELECT 'permission', jsonb_build_array(id, action) FROM "Permission"
      UNION ALL SELECT 'owner', to_jsonb(x) FROM owner x
      UNION ALL SELECT 'account', jsonb_build_array(x."identityId", x.wid) FROM "WhatsAppAccount" x WHERE id = ${accountId}
      UNION ALL SELECT 'subowner', jsonb_build_array(x.status) FROM "Subowner" x
        WHERE x."whatsAppAccountId" = ${accountId} AND x."identityId" = ${actorId}
      UNION ALL SELECT 'identity', jsonb_build_array(x.id, x.wid) FROM "WaIdentity" x
        WHERE x.id = ${actorId} OR x.wid = (SELECT wid FROM owner)
      UNION ALL SELECT 'alias', jsonb_build_array(x."identityId", x.wid, x.kind, x.source)
        FROM "WaIdentityAlias" x WHERE x."identityId" = ${actorId} OR x.wid = (SELECT wid FROM owner)
      UNION ALL SELECT 'plugin', jsonb_build_array(x."scopeId", x."pluginId", x.enabled, x."configJson")
        FROM "PluginInstance" x JOIN scopes s ON s.id = x."scopeId"
      UNION ALL SELECT 'plugin-member', jsonb_build_array(x."scopeId", x."pluginId", x."configJson")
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

import { EnrollmentStatus, KnownAccessSourceKind, type PrismaClient } from '@prisma/client';
import type { PluginIdentityAccess, PluginIdentityScopeMembership } from '../../../../packages/plugin-sdk/src/identity-access';
import { stableWaIdentityIdSchema } from '../../../../packages/plugin-sdk/src/identity-access';
import { FederatedSubjectLinkService } from '../../identity/federatedSubjectLinkService';
import { federatedLinkAccountId } from '../../identity/federatedSubjectLink';
import { parseCanonicalHttpsIssuer } from '../../identity/clientCredentialsTokenProvider';
import { PluginScopeResolver } from './pluginScopeResolver';

export class AccountPluginIdentityAccess implements PluginIdentityAccess {
  private readonly scopes: PluginScopeResolver;
  constructor(
    private readonly db: PrismaClient,
    private readonly whatsAppAccountId: string,
    private readonly runtimeBindingId: string,
    private readonly pluginId: string,
    private readonly allowedIssuer: string,
    private readonly links: Pick<FederatedSubjectLinkService, 'resolveSubjectForIdentity'> = new FederatedSubjectLinkService()
  ) {
    this.scopes = new PluginScopeResolver(db, whatsAppAccountId, runtimeBindingId);
  }

  async listEnabledScopeMemberships(identityId: string): Promise<PluginIdentityScopeMembership[]> {
    const normalized = identityId.trim();
    if (!normalized) return [];
    stableWaIdentityIdSchema.parse(normalized);
    if (/@(?:c\.us|s\.whatsapp\.net|lid)$/iu.test(normalized)) throw new Error('A stable identity ID is required');
    const records = await this.db.identityAccessRecord.findMany({
      where: { runtimeBindingId: this.runtimeBindingId, identityId: normalized, active: true,
        sourceKind: { in: [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER] },
        group: { is: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED } } },
      select: { group: { select: { id: true, chatId: true, displayName: true } } },
      orderBy: { id: 'asc' }
    });
    const groups = new Map(records.flatMap(record => record.group ? [[record.group.id, record.group] as const] : []));
    const found = new Map<string, PluginIdentityScopeMembership>();
    for (const group of groups.values()) {
      for (const resolved of await this.scopes.resolveGroupScopes(group.chatId)) {
        // Bot Profiles v2: the scope is the chat's unit and its settings are the profile this bot uses there.
        const profileId = resolved.botProfileId;
        const scope = profileId
          ? await this.db.unit.findUnique({ where: { id: resolved.scopeId }, select: { name: true } })
          : await this.db.botProfile.findFirst({ where: { id: resolved.scopeId, whatsAppAccountId: this.whatsAppAccountId }, select: { name: true } });
        if (!scope) continue;
        const lineage = profileId ? [profileId] : await this.scopes.resolveEffectiveScopeIds(resolved.scopeId);
        const instances = await this.db.pluginInstance.findMany({
          where: { pluginId: this.pluginId, enabled: true, botProfileId: { in: lineage },
            ...(profileId ? {} : { botProfile: { whatsAppAccountId: this.whatsAppAccountId } }) },
          select: { botProfileId: true, configJson: true }
        });
        if (!instances.length) continue;
        const byScope = new Map(instances.map(instance => [instance.botProfileId, instance.configJson]));
        const enabledConfigLayers = lineage.flatMap(scopeId => {
          const config = byScope.get(scopeId);
          return config && typeof config === 'object' && !Array.isArray(config) ? [config as Record<string, unknown>] : [];
        });
        found.set(`${resolved.scopeId}:${resolved.groupId}`, {
          scopeId: resolved.scopeId, groupId: resolved.groupId, groupWid: resolved.groupWid,
          managementMode: resolved.managementMode, scopeLabel: scope.name.trim() || group.displayName || resolved.groupWid,
          label: group.displayName || resolved.groupWid, enabledConfigLayers
        });
      }
    }
    return [...found.values()].sort((left, right) => left.label.localeCompare(right.label) || left.scopeId.localeCompare(right.scopeId));
  }

  async hasLinkedAccount(identityId: string): Promise<boolean> {
    const normalized = identityId.trim();
    if (!normalized || /@(?:c\.us|s\.whatsapp\.net|lid)$/iu.test(normalized)) return false;
    let issuer: string;
    try {
      issuer = parseCanonicalHttpsIssuer(this.allowedIssuer);
    } catch {
      return false;
    }
    const link = await this.db.federatedSubjectLink.findFirst({
      where: { identityId: normalized, issuer, revokedAt: null, verifiedAt: { lte: new Date() } },
      select: { identityId: true }
    });
    return Boolean(link);
  }

  async resolveSubjectForIdentity(input: { issuer: string; identityId: string }) {
    const issuer = parseCanonicalHttpsIssuer(input.issuer);
    if (issuer !== parseCanonicalHttpsIssuer(this.allowedIssuer)) throw new Error('Federated issuer is not configured for this runtime');
    if (!(await this.listEnabledScopeMemberships(input.identityId)).length) throw new Error('Identity has no enabled plugin membership in this runtime');
    const link = await this.links.resolveSubjectForIdentity({ issuer, identityId: input.identityId.trim() });
    const { accountId: _accountId, topomareUserId, ...rest } = link;
    return {
      ...rest,
      accountId: federatedLinkAccountId(link),
      ...(topomareUserId ? { topomareUserId } : {})
    };
  }
}

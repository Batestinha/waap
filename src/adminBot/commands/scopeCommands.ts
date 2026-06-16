import type { CommandRouter } from '../router/commandRouter';
import type { CommandTargetSpec } from '../router/commandMetadata';
import type { TranslateFn } from '../../platform/i18n';
import type {
  ScopeDeleteOptions,
  ScopeDeleteBlockers,
  ScopeDump,
  ScopeDumpAccessRecord,
  ScopeDumpActionRateLimit,
  ScopeDumpAuditLog,
  ScopeDumpCommunityPolicy,
  ScopeDumpFlowSession,
  ScopeDumpGroupSummary,
  ScopeDumpIdentitySummary,
  ScopeDumpLanguagePack,
  ScopeDumpLocalePreference,
  ScopeDumpPermissionOverride,
  ScopeDumpPluginDataRecord,
  ScopeDumpPluginIdentityConfig,
  ScopeDumpPluginInstance,
  ScopeDumpPluginQuotaUsage,
  ScopeDumpRoleAssignment,
  ScopeManager,
  ScopeSummary,
  ScopeTree,
  ScopeTreeNode
} from '../../platform/governance/scopes/scopeManager';

const MAX_TREE_LINES = 80;
const SCOPE_AT_POSITION_0: CommandTargetSpec = { kind: 'scope', position: 0 };

export function registerScopeCommands(router: CommandRouter, scopes: ScopeManager): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    permission: 'permission.inspect',
    auditAction: 'scope.inspect',
    mutation: 'none' as const
  };

  router.register('scope', 'list', {
    ...admin,
    help: {
      familyKey: 'core.help.family.scopes',
      familyOrder: 52,
      order: 10,
      usage: '/scope list',
      descriptionKey: 'core.help.description.scopeList'
    }
  }, async ({ t }) => {
    const rows = await scopes.listScopes();
    return {
      handled: true,
      text: rows.length > 0 ? rows.map(formatScopeListRow).join('\n') : t('core.scope.empty')
    };
  });

  router.register('scope', 'dump', {
    ...admin,
    help: {
      familyKey: 'core.help.family.scopes',
      familyOrder: 52,
      order: 20,
      usage: '/scope dump [scopeId]',
      descriptionKey: 'core.help.description.scopeDump'
    },
    targets: [SCOPE_AT_POSITION_0]
  }, async ({ command, targets, t }) => {
    const scopeId = targets?.scope?.id ?? command.args[0];
    const dump = await scopes.dumpScopes(scopeId);
    if (!dump) {
      return { handled: true, text: t('core.scope.notFound', { scopeId }) };
    }
    if (dump.length === 0) {
      return { handled: true, text: t('core.scope.empty') };
    }
    return { handled: true, text: dump.map(formatScopeDump).join('\n---\n') };
  });

  router.register('scope', 'tree', {
    ...admin,
    help: {
      familyKey: 'core.help.family.scopes',
      familyOrder: 52,
      order: 30,
      usage: '/scope tree [scopeId]',
      descriptionKey: 'core.help.description.scopeTree'
    }
  }, async ({ command, t }) => {
    const rootScopeId = command.args[0];
    const tree = await scopes.buildTree(rootScopeId);
    if (!tree) {
      return { handled: true, text: t('core.scope.notFound', { scopeId: rootScopeId ?? '' }) };
    }
    const rendered = formatScopeTree(tree);
    if (rendered.lines.length === 0) {
      return { handled: true, text: t('core.scope.empty') };
    }
    return {
      handled: true,
      text: rendered.truncated
        ? [...rendered.lines, t('core.scope.treeTruncated', { limit: MAX_TREE_LINES })].join('\n')
        : rendered.lines.join('\n')
    };
  });

  router.register('scope', 'delete', {
    ...admin,
    permission: 'group.scope.manage',
    auditAction: 'scope.delete',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.scopes',
      familyOrder: 52,
      order: 40,
      usage: '/scope delete scopeId [--confirm] [--detach-groups] [--delete-children] [--clear-plugin-config] [--clear-permissions] [--clear-runtime-data]',
      descriptionKey: 'core.help.description.scopeDelete'
    }
  }, async ({ command, t }) => {
    const scopeId = command.args[0];
    if (!scopeId) {
      return { handled: true, text: t('core.scope.usageDelete') };
    }
    const options = parseDeleteOptions(command.args.slice(1));
    const result = await scopes.deleteScope(scopeId, options);
    if (!result) {
      return { handled: true, text: t('core.scope.notFound', { scopeId }) };
    }
    if (!result.deleted) {
      return {
        handled: true,
        text: [
          t('core.scope.deleteBlocked', { scopeId }),
          formatDeleteBlockers(result.blockers),
          t('core.scope.deleteHint')
        ].join('\n')
      };
    }
    return {
      handled: true,
      text: t('core.scope.deleted', {
        scopeId,
        count: String(result.deletedScopeIds.length)
      })
    };
  });
}

function formatScopeListRow(scope: ScopeSummary): string {
  return [
    `${scope.id}`,
    `kind=${scope.kind}`,
    `name=${scope.name}`,
    `parent=${scope.parentName ? `${scope.parentName} (${scope.parentScopeId})` : scope.parentScopeId ?? 'none'}`,
    `groups=${scope.groupCount}`
  ].join(' ');
}

function formatScopeDump(scope: ScopeDump): string {
  return [
    `id=${scope.id}`,
    `name=${scope.name}`,
    `kind=${scope.kind}`,
    `parent=${scope.parentName ? `${scope.parentName} (${scope.parentScopeId})` : scope.parentScopeId ?? 'none'}`,
    `createdBy=${scope.createdBy ? formatIdentity(scope.createdBy) : 'none'}`,
    `createdAt=${scope.createdAt.toISOString()}`,
    `children=${scope.children.length > 0 ? scope.children.map((child) => `${child.name} (${child.id}, ${child.kind})`).join(', ') : 'none'}`,
    `groups=${formatSection(scope.groups, formatDumpGroup)}`,
    `pluginInstances=${formatSection(scope.pluginInstances, formatPluginInstance)}`,
    `pluginIdentityConfigs=${formatSection(scope.pluginIdentityConfigs, formatPluginIdentityConfig)}`,
    `pluginQuotaUsage=${formatSection(scope.pluginQuotaUsages, formatPluginQuotaUsage)}`,
    `pluginDataRecords=${formatSection(scope.pluginDataRecords, formatPluginDataRecord)}`,
    `roleAssignments=${formatSection(scope.roleAssignments, formatRoleAssignment)}`,
    `permissionOverrides=${formatSection(scope.permissionOverrides, formatPermissionOverride)}`,
    `languagePacks=${formatSection(scope.languagePacks, formatLanguagePack)}`,
    `localePreferences=${formatSection(scope.localePreferences, formatLocalePreference)}`,
    `accessRecords=${formatSection(scope.accessRecords, formatAccessRecord)}`,
    `flowSessions=${formatSection(scope.flowSessions, formatFlowSession)}`,
    `actionRateLimits=${formatSection(scope.actionRateLimits, formatActionRateLimit)}`,
    `communityPolicies=${formatSection(scope.communityPolicies, formatCommunityPolicy)}`,
    `auditLogs=${formatSection(scope.auditLogs, formatAuditLog)}`
  ].join('\n');
}

function formatSection<T>(rows: T[], formatter: (row: T) => string): string {
  return rows.length > 0 ? rows.map(formatter).join('; ') : 'none';
}

function formatDumpGroup(group: ScopeDumpGroupSummary): string {
  return [
    `${group.displayName} (id=${group.id}, chatId=${group.chatId})`,
    `status=${group.enrollmentStatus}`,
    `mode=${group.managementMode}`,
    group.createdAt ? `created=${group.createdAt.toISOString()}` : undefined,
    group.updatedAt ? `updated=${group.updatedAt.toISOString()}` : undefined,
    `community=${formatGroupCommunity(group)}`,
    `botLastKnown=${formatCapability(group)}`
  ].filter(Boolean).join(' ');
}

function formatPluginInstance(instance: ScopeDumpPluginInstance): string {
  return [
    `${instance.pluginId}`,
    `enabled=${instance.enabled}`,
    `config=${formatJson(instance.configJson)}`,
    `created=${instance.createdAt.toISOString()}`,
    `updated=${instance.updatedAt.toISOString()}`
  ].join(' ');
}

function formatPluginIdentityConfig(config: ScopeDumpPluginIdentityConfig): string {
  return [
    `${config.pluginId}`,
    `identity=${formatIdentity(config.identity)}`,
    `config=${formatJson(config.configJson)}`,
    `created=${config.createdAt.toISOString()}`,
    `updated=${config.updatedAt.toISOString()}`
  ].join(' ');
}

function formatPluginQuotaUsage(usage: ScopeDumpPluginQuotaUsage): string {
  return [
    `${usage.pluginId}`,
    `identity=${formatIdentity(usage.identity)}`,
    `provider=${usage.provider}`,
    `period=${usage.periodKind}:${usage.periodKey}`,
    `scopeKey=${usage.scopeKey}`,
    `requests=${usage.requestCount}`,
    `created=${usage.createdAt.toISOString()}`,
    `updated=${usage.updatedAt.toISOString()}`
  ].join(' ');
}

function formatPluginDataRecord(record: ScopeDumpPluginDataRecord): string {
  return [
    `${record.pluginId}`,
    `key=${record.key}`,
    `value=${formatJson(record.valueJson)}`,
    `created=${record.createdAt.toISOString()}`,
    `updated=${record.updatedAt.toISOString()}`
  ].join(' ');
}

function formatRoleAssignment(assignment: ScopeDumpRoleAssignment): string {
  return [
    `identity=${formatIdentity(assignment.identity)}`,
    `role=${assignment.roleName}`,
    assignment.grantedBy ? `grantedBy=${formatIdentity(assignment.grantedBy)}` : undefined,
    `created=${assignment.createdAt.toISOString()}`,
    assignment.expiresAt ? `expires=${assignment.expiresAt.toISOString()}` : undefined,
    assignment.revokedAt ? `revoked=${assignment.revokedAt.toISOString()}` : undefined
  ].filter(Boolean).join(' ');
}

function formatPermissionOverride(override: ScopeDumpPermissionOverride): string {
  return [
    `identity=${formatIdentity(override.identity)}`,
    `permission=${override.permissionAction}`,
    `effect=${override.effect.toLowerCase()}`,
    `created=${override.createdAt.toISOString()}`,
    override.expiresAt ? `expires=${override.expiresAt.toISOString()}` : undefined
  ].filter(Boolean).join(' ');
}

function formatLanguagePack(pack: ScopeDumpLanguagePack): string {
  return [
    `${pack.locale}`,
    `pack=${pack.packId}@${pack.version}`,
    `displayName=${pack.displayName}`,
    `enabled=${pack.enabled}`,
    pack.source ? `source=${pack.source}` : undefined,
    `installed=${pack.installedAt.toISOString()}`,
    `updated=${pack.updatedAt.toISOString()}`
  ].filter(Boolean).join(' ');
}

function formatLocalePreference(preference: ScopeDumpLocalePreference): string {
  return [
    `locale=${preference.locale}`,
    `created=${preference.createdAt.toISOString()}`,
    `updated=${preference.updatedAt.toISOString()}`
  ].join(' ');
}

function formatAccessRecord(record: ScopeDumpAccessRecord): string {
  return [
    `identity=${formatIdentity(record.identity)}`,
    `plane=${record.plane}`,
    `source=${record.sourceKind}${record.sourceId ? `:${record.sourceId}` : ''}`,
    record.group ? `group=${record.group.displayName}(${record.group.chatId})` : undefined,
    `active=${record.active}`,
    `firstSeen=${record.firstSeenAt.toISOString()}`,
    `lastSeen=${record.lastSeenAt.toISOString()}`
  ].filter(Boolean).join(' ');
}

function formatFlowSession(session: ScopeDumpFlowSession): string {
  return [
    `type=${session.flowType}`,
    `chat=${session.chatId}`,
    session.originChatId ? `origin=${session.originChatId}` : undefined,
    session.conversationChatId ? `conversation=${session.conversationChatId}` : undefined,
    `identityId=${session.identityId}`,
    `status=${session.status}`,
    `expires=${session.expiresAt.toISOString()}`,
    `created=${session.createdAt.toISOString()}`,
    `updated=${session.updatedAt.toISOString()}`
  ].filter(Boolean).join(' ');
}

function formatActionRateLimit(rateLimit: ScopeDumpActionRateLimit): string {
  return [
    `actor=${rateLimit.actorWid}`,
    `action=${rateLimit.action}`,
    `scopeKey=${rateLimit.scopeKey}`,
    `lastAttempt=${rateLimit.lastAttemptAt.toISOString()}`,
    `created=${rateLimit.createdAt.toISOString()}`,
    `updated=${rateLimit.updatedAt.toISOString()}`
  ].join(' ');
}

function formatCommunityPolicy(policy: ScopeDumpCommunityPolicy): string {
  return [
    `community=${policy.communityGroup.displayName}(${policy.communityGroup.chatId})`,
    `enabled=${policy.enabled}`,
    `created=${policy.createdAt.toISOString()}`,
    `updated=${policy.updatedAt.toISOString()}`
  ].join(' ');
}

function formatAuditLog(log: ScopeDumpAuditLog): string {
  return [
    `${log.createdAt.toISOString()}`,
    `id=${log.id}`,
    `action=${log.action}`,
    `actor=${log.actor ? formatIdentity(log.actor) : 'system'}`,
    log.group ? `group=${log.group.displayName}(${log.group.chatId})` : undefined,
    log.targetJson ? `target=${formatJson(log.targetJson)}` : undefined,
    log.metadataJson ? `metadata=${formatJson(log.metadataJson)}` : undefined
  ].filter(Boolean).join(' ');
}

function formatGroupCommunity(group: ScopeDumpGroupSummary): string {
  const metadata = group.communityMetadata;
  const policy = group.communityPolicy;
  if (!metadata && !policy) {
    return 'unknown';
  }
  return [
    metadata ? [
      metadata.linkedParentChatId ? `parent=${metadata.linkedParentChatId}` : 'parent=none',
      metadata.isCommunity !== undefined && metadata.isCommunity !== null ? `isCommunity=${metadata.isCommunity}` : undefined,
      metadata.isCommunityAnnounce !== undefined && metadata.isCommunityAnnounce !== null ? `announce=${metadata.isCommunityAnnounce}` : undefined,
      `source=${metadata.metadataSource}`,
      `observed=${metadata.observedAt.toISOString()}`
    ].filter(Boolean).join(',') : undefined,
    policy ? [
      `inheritance=${policy.enabled ? 'on' : 'off'}`,
      `mappedScope=${policy.communityScopeName ?? policy.communityScopeId ?? 'none'}`,
      `policyUpdated=${policy.updatedAt.toISOString()}`
    ].join(',') : undefined
  ].filter(Boolean).join(',');
}

function formatCapability(group: ScopeDumpGroupSummary): string {
  const capability = group.latestCapability;
  if (!capability) {
    return 'unknown';
  }
  return [
    `member=${capability.botIsMember}`,
    `admin=${capability.botIsAdmin}`,
    `send=${capability.canSend}`,
    `changeInfo=${capability.canChangeInfo}`,
    `addMembers=${capability.canAddMembers}`,
    `removeMembers=${capability.canRemoveMembers}`,
    `promoteDemote=${capability.canPromoteDemote}`,
    `deleteMessages=${capability.canDeleteMessages}`,
    `approveMembers=${capability.canApproveMembers}`,
    `manageInvite=${capability.canManageInvite}`,
    `setSubject=${capability.canSetSubject}`,
    `setDescription=${capability.canSetDescription}`,
    `checked=${capability.checkedAt.toISOString()}`
  ].join(',');
}

function formatIdentity(identity: ScopeDumpIdentitySummary): string {
  return identity.displayName ? `${identity.displayName} (${identity.wid})` : identity.wid;
}

function formatJson(value: unknown): string {
  return JSON.stringify(redactSensitiveValue(value));
}

function redactSensitiveValue(value: unknown, key = ''): unknown {
  if (isSensitiveKey(key)) {
    return '[redacted]';
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitiveValue(entry));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        redactSensitiveValue(entryValue, entryKey)
      ])
    );
  }
  return value;
}

function isSensitiveKey(key: string): boolean {
  return /(token|secret|password|api[-_]?key|auth|credential|private[-_]?key|access[-_]?key)/i.test(key);
}

function formatScopeTree(tree: ScopeTree): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let truncated = false;

  for (const root of tree.roots) {
    appendNode(root, 0, lines, () => {
      truncated = true;
    });
    if (truncated) {
      break;
    }
  }

  return { lines, truncated };
}

function appendNode(
  node: ScopeTreeNode,
  depth: number,
  lines: string[],
  markTruncated: () => void
): void {
  if (lines.length >= MAX_TREE_LINES) {
    markTruncated();
    return;
  }
  const indent = '  '.repeat(depth);
  lines.push(`${indent}- ${node.name} (${node.id}) kind=${node.kind} groups=${node.groupCount}${node.cycle ? ' [cycle]' : ''}`);
  if (node.cycle) {
    return;
  }
  for (const child of node.children) {
    appendNode(child, depth + 1, lines, markTruncated);
  }
}

function parseDeleteOptions(args: string[]): ScopeDeleteOptions {
  const flags = new Set(args);
  return {
    confirm: flags.has('--confirm'),
    detachGroups: flags.has('--detach-groups'),
    deleteChildren: flags.has('--delete-children'),
    clearPluginConfig: flags.has('--clear-plugin-config'),
    clearPermissions: flags.has('--clear-permissions'),
    clearRuntimeData: flags.has('--clear-runtime-data')
  };
}

function formatDeleteBlockers(blockers: ScopeDeleteBlockers): string {
  const entries = Object.entries(blockers).filter(([, count]) => count > 0);
  return entries.length > 0
    ? entries.map(([name, count]) => `${name}=${count}`).join(' ')
    : 'no blockers';
}

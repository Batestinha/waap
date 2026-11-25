import { PermissionEffect } from '@prisma/client';
import type { CommandContext, CommandRouter } from '../router/commandRouter';
import type { CommandTargetSpec } from '../router/commandMetadata';
import { formatUserLabel, UserLabelService } from '../../platform/identity/userLabel';
import type { TranslateFn } from '../../platform/i18n';
import type {
  EffectivePermissionSummary,
  PermissionInspectionFilter,
  PermissionManager,
  PermissionOverrideClearResult,
  PermissionOverrideMutationResult,
  PermissionOverrideSummary,
  RoleAssignmentSummary
} from '../../platform/governance/permissions/permissionManager';

const MAX_PERMISSION_INSPECTION_LINES = 80;
const IDENTITY_TARGET: CommandTargetSpec = { kind: 'identity', mention: true, position: 0 };
const PERMISSION_ACTION_TARGET: CommandTargetSpec = { kind: 'permission', position: 0 };
const ROLE_TARGET: CommandTargetSpec = { kind: 'role', position: 1 };
const SCOPE_FLAG_TARGET: CommandTargetSpec = {
  kind: 'scope',
  flag: ['scope', 'scope-id'],
  fallback: 'current_scope'
};
const SCOPE_AT_POSITION_1: CommandTargetSpec = { ...SCOPE_FLAG_TARGET, position: 1 };
const SCOPE_AT_POSITION_2: CommandTargetSpec = { ...SCOPE_FLAG_TARGET, position: 2 };

export function registerPermissionCommands(router: CommandRouter, permissions: PermissionManager): void {
  const userLabels = new UserLabelService();
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    auditAction: 'permission.admin',
    mutation: 'none' as const
  };

  router.register('pm', 'roles', {
    ...admin,
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 10,
      usage: '/pm roles',
      descriptionKey: 'core.help.description.permissionRoles'
    }
  }, async () => {
    await permissions.seedDefaults();
    const roles = await permissions.listRoles();
    return { handled: true, text: roles.map((role) => `${role.name}: ${role.description}`).join('\n') };
  });

  router.register('pm', 'grant', {
    ...admin,
    permission: 'permission.grant',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 20,
      usage: '/pm grant @user role_name [scopeId|--scope scopeId]',
      descriptionKey: 'core.help.description.permissionGrant'
    },
    targets: [IDENTITY_TARGET, ROLE_TARGET, SCOPE_AT_POSITION_2]
  }, async (context) => {
    const { message, command, transport, t } = context;
    const targetWid = identityTarget(context);
    const roleName = roleTarget(context) ?? command.args.find((arg) => !arg.includes('@') && arg !== targetWid);
    if (!targetWid || !roleName) {
      return { handled: true, text: t('core.permission.usageGrant'), messageSlot: { key: 'core.permission.usageGrant' } };
    }
    await permissions.grantRole({
      actorWid: message.senderWid,
      targetWid,
      roleName,
      ...(scopeTarget(context) ? { scopeId: scopeTarget(context) } : {})
    });
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: t('core.permission.granted', { roleName, targetLabel }), messageSlot: { key: 'core.permission.granted' } };
  });

  router.register('pm', 'revoke', {
    ...admin,
    permission: 'permission.revoke',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 30,
      usage: '/pm revoke @user role_name [scopeId|--scope scopeId]',
      descriptionKey: 'core.help.description.permissionRevoke'
    },
    targets: [IDENTITY_TARGET, ROLE_TARGET, SCOPE_AT_POSITION_2]
  }, async (context) => {
    const { message, command, transport, t } = context;
    const targetWid = identityTarget(context);
    const roleName = roleTarget(context) ?? command.args.find((arg) => !arg.includes('@') && arg !== targetWid);
    if (!targetWid || !roleName) {
      return { handled: true, text: t('core.permission.usageRevoke'), messageSlot: { key: 'core.permission.usageRevoke' } };
    }
    const count = await permissions.revokeRole({
      actorWid: message.senderWid,
      targetWid,
      roleName,
      ...(scopeTarget(context) ? { scopeId: scopeTarget(context) } : {})
    });
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: t('core.permission.revoked', { count, targetLabel }), messageSlot: { key: 'core.permission.revoked' } };
  });

  router.register('pm', 'allow', {
    ...admin,
    permission: 'permission.grant',
    auditAction: 'permission.override.allowed',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 31,
      usage: '/pm allow @user permission.action [scopeId] [reason...]',
      descriptionKey: 'core.help.description.permissionAllow'
    }
  }, async ({ message, command, t }) => {
    const parsed = overrideMutationArgs(command.mentions, command.args);
    if (!parsed.targetWid) {
      return { handled: true, text: t('core.permission.usageAllow'), messageSlot: { key: 'core.permission.usageAllow' } };
    }
    if (!parsed.action) {
      return { handled: true, text: t('core.permission.usageAllow'), messageSlot: { key: 'core.permission.usageAllow' } };
    }
    const result = await permissions.setOverride({
      actorWid: message.senderWid,
      targetWid: parsed.targetWid,
      action: parsed.action,
      effect: PermissionEffect.ALLOW,
      ...(parsed.scopeId ? { scopeId: parsed.scopeId } : {}),
      ...(parsed.reason ? { reason: parsed.reason } : {})
    });
    return {
      handled: true,
      text: formatOverrideMutationResult(result, t, Boolean(parsed.reason))
    };
  });

  router.register('pm', 'deny', {
    ...admin,
    permission: 'permission.grant',
    auditAction: 'permission.override.denied',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 32,
      usage: '/pm deny @user permission.action [scopeId] [reason...]',
      descriptionKey: 'core.help.description.permissionDeny'
    }
  }, async ({ message, command, t }) => {
    const parsed = overrideMutationArgs(command.mentions, command.args);
    if (!parsed.targetWid) {
      return { handled: true, text: t('core.permission.usageDeny'), messageSlot: { key: 'core.permission.usageDeny' } };
    }
    if (!parsed.action) {
      return { handled: true, text: t('core.permission.usageDeny'), messageSlot: { key: 'core.permission.usageDeny' } };
    }
    const result = await permissions.setOverride({
      actorWid: message.senderWid,
      targetWid: parsed.targetWid,
      action: parsed.action,
      effect: PermissionEffect.DENY,
      ...(parsed.scopeId ? { scopeId: parsed.scopeId } : {}),
      ...(parsed.reason ? { reason: parsed.reason } : {})
    });
    return {
      handled: true,
      text: formatOverrideMutationResult(result, t, Boolean(parsed.reason))
    };
  });

  router.register('pm', 'clear-override', {
    ...admin,
    permission: 'permission.revoke',
    auditAction: 'permission.override.cleared',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 33,
      usage: '/pm clear-override @user permission.action [scopeId]',
      descriptionKey: 'core.help.description.permissionClearOverride'
    }
  }, async ({ message, command, t }) => {
    const parsed = overrideClearArgs(command.mentions, command.args);
    if (!parsed.targetWid || !parsed.action) {
      return { handled: true, text: t('core.permission.usageClearOverride'), messageSlot: { key: 'core.permission.usageClearOverride' } };
    }
    const result = await permissions.clearOverride({
      actorWid: message.senderWid,
      targetWid: parsed.targetWid,
      action: parsed.action,
      ...(parsed.scopeId ? { scopeId: parsed.scopeId } : {})
    });
    return { handled: true, text: formatOverrideClearResult(result, t) };
  });

  router.register('pm', 'assignments', {
    ...admin,
    permission: 'permission.inspect',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 35,
      usage: '/pm assignments [@user|scopeId|roleName]',
      descriptionKey: 'core.help.description.permissionAssignments'
    }
  }, async ({ command, t }) => {
    const rows = await permissions.listAssignments(inspectionFilter(command));
    return {
      handled: true,
      text: formatInspectionRows(
        rows.map(formatAssignmentRow),
        t('core.permission.noRoleAssignments'),
        t
      )
    };
  });

  router.register('pm', 'overrides', {
    ...admin,
    permission: 'permission.inspect',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 36,
      usage: '/pm overrides [@user|scopeId|permission.action]',
      descriptionKey: 'core.help.description.permissionOverrides'
    }
  }, async ({ command, t }) => {
    const rows = await permissions.listOverrides(inspectionFilter(command));
    return {
      handled: true,
      text: formatInspectionRows(
        rows.map(formatOverrideRow),
        t('core.permission.noOverrides'),
        t
      )
    };
  });

  router.register('pm', 'effective', {
    ...admin,
    permission: 'permission.inspect',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 37,
      usage: '/pm effective @user [scopeId]',
      descriptionKey: 'core.help.description.permissionEffective'
    }
  }, async ({ command, t }) => {
    const targetWid = targetFrom(command.mentions, command.args);
    if (!targetWid) {
      return { handled: true, text: t('core.permission.usageEffective'), messageSlot: { key: 'core.permission.usageEffective' } };
    }
    const summary = await permissions.effectivePermissions(targetWid, scopeIdFrom(command.args, targetWid));
    return { handled: true, text: formatEffectivePermissions(summary, t) };
  });

  router.register('pm', 'matrix', {
    ...admin,
    permission: 'permission.inspect',
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 40,
      usage: '/pm matrix',
      descriptionKey: 'core.help.description.permissionMatrix'
    }
  }, async () => {
    await permissions.seedDefaults();
    return { handled: true, text: await permissions.permissionMatrix() };
  });

  router.register('pm', 'who-can', {
    ...admin,
    permission: 'permission.inspect',
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 50,
      usage: '/pm who-can permission.action [scopeId|--scope scopeId]',
      descriptionKey: 'core.help.description.permissionWhoCan'
    },
    targets: [PERMISSION_ACTION_TARGET, SCOPE_AT_POSITION_1]
  }, async (context) => {
    const { t } = context;
    const action = permissionActionTarget(context);
    if (!action) {
      return { handled: true, text: t('core.permission.usageWhoCan'), messageSlot: { key: 'core.permission.usageWhoCan' } };
    }
    const rows = await permissions.whoCan(action, scopeTarget(context));
    return { handled: true, text: rows.length > 0 ? rows.join('\n') : t('core.permission.noAssignments', { action }) };
  });

  router.register('pm', 'why', {
    ...admin,
    permission: 'permission.inspect',
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 60,
      usage: '/pm why permission.action [@target] [--scope scopeId]',
      descriptionKey: 'core.help.description.permissionWhy'
    },
    targets: [PERMISSION_ACTION_TARGET, SCOPE_FLAG_TARGET]
  }, async (context) => {
    const { message, command, t } = context;
    const targetWid = command.mentions[0];
    const action = permissionActionTarget(context);
    if (!action) {
      return { handled: true, text: t('core.permission.usageWhy'), messageSlot: { key: 'core.permission.usageWhy' } };
    }
    return { handled: true, text: await permissions.why(message.senderWid, action, scopeTarget(context), targetWid, t) };
  });

  router.register('pm', 'simulate', {
    ...admin,
    permission: 'permission.inspect',
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 70,
      usage: '/pm simulate permission.action [@target] [--scope scopeId]',
      descriptionKey: 'core.help.description.permissionSimulate'
    },
    targets: [PERMISSION_ACTION_TARGET, SCOPE_FLAG_TARGET]
  }, async (context) => {
    const { message, command, t } = context;
    const targetWid = command.mentions[0];
    const action = permissionActionTarget(context);
    if (!action) {
      return { handled: true, text: t('core.permission.usageSimulate'), messageSlot: { key: 'core.permission.usageSimulate' } };
    }
    return { handled: true, text: await permissions.why(message.senderWid, action, scopeTarget(context), targetWid, t) };
  });
}

function permissionActionTarget(context: CommandContext): string | undefined {
  return context.targets?.permission?.id ?? context.command.args[0];
}

function identityTarget(context: CommandContext): string | undefined {
  return context.targets?.identity?.id ?? context.command.mentions[0] ?? context.command.args[0];
}

function roleTarget(context: CommandContext): string | undefined {
  return context.targets?.role?.id;
}

function scopeTarget(context: CommandContext): string | undefined {
  return context.targets?.scope?.id ?? context.scopeId;
}

function inspectionFilter(command: { mentions: string[]; args: string[] }): PermissionInspectionFilter | undefined {
  const target = targetFrom(command.mentions, command.args);
  if (!target) {
    return undefined;
  }
  return target.includes('@') ? { kind: 'identity', value: target } : { kind: 'query', value: target };
}

function targetFrom(mentions: string[], args: string[]): string | undefined {
  return mentions[0] ?? args.find((arg) => arg.includes('@')) ?? args[0];
}

function scopeIdFrom(args: string[], targetWid: string): string | undefined {
  return args.find((arg) => arg !== targetWid && !arg.includes('@'));
}

function overrideMutationArgs(mentions: string[], args: string[]): {
  targetWid?: string | undefined;
  action?: string | undefined;
  scopeId?: string | undefined;
  reason?: string | undefined;
} {
  const { targetWid, remaining } = overrideBaseArgs(mentions, args);
  const [action, scopeId, ...reasonParts] = remaining;
  const reason = reasonParts.join(' ').trim();
  return {
    targetWid,
    action,
    scopeId,
    ...(reason ? { reason } : {})
  };
}

function overrideClearArgs(mentions: string[], args: string[]): {
  targetWid?: string | undefined;
  action?: string | undefined;
  scopeId?: string | undefined;
} {
  const { targetWid, remaining } = overrideBaseArgs(mentions, args);
  const [action, scopeId] = remaining;
  return { targetWid, action, scopeId };
}

function overrideBaseArgs(mentions: string[], args: string[]): {
  targetWid?: string | undefined;
  remaining: string[];
} {
  const targetArgIndex = args.findIndex((arg) => arg.includes('@'));
  const targetWid = mentions[0] ?? (targetArgIndex >= 0 ? args[targetArgIndex] : undefined);
  return {
    targetWid,
    remaining: args.filter((_, index) => index !== targetArgIndex)
  };
}

function formatOverrideMutationResult(
  result: PermissionOverrideMutationResult,
  t: TranslateFn,
  reasonSupplied: boolean
): string {
  if (!result.ok) {
    switch (result.reason) {
      case 'unknown-permission':
        return t('core.permission.unknownAction', { action: result.action });
      case 'scope-not-found':
        return t('core.permission.scopeNotFound', { scopeId: result.scopeId });
      case 'unsafe-owner-deny':
        return t('core.permission.ownerCriticalDenyRejected', {
          targetWid: result.targetWid,
          action: result.action
        });
    }
  }

  const lines = [
    t('core.permission.overrideSet', {
      effect: result.effect.toLowerCase(),
      targetLabel: formatUserLabel(result.targetWid, result.targetDisplayName),
      action: result.action,
      scopeName: result.scopeName,
      scopeId: result.scopeId
    })
  ];
  if (reasonSupplied && !result.reasonStored) {
    lines.push(t('core.permission.reasonNotStored'));
  }
  return lines.join('\n');
}

function formatOverrideClearResult(result: PermissionOverrideClearResult, t: TranslateFn): string {
  if (!result.ok) {
    switch (result.reason) {
      case 'principal-not-found':
        return t('core.permission.principalNotFound', { targetWid: result.targetWid });
      case 'unknown-permission':
        return t('core.permission.unknownAction', { action: result.action });
      case 'scope-not-found':
        return t('core.permission.scopeNotFound', { scopeId: result.scopeId });
    }
  }

  const values = {
    targetLabel: formatUserLabel(result.targetWid, result.targetDisplayName),
    action: result.action,
    scopeName: result.scopeName,
    scopeId: result.scopeId
  };
  return result.cleared
    ? t('core.permission.overrideCleared', values)
    : t('core.permission.overrideNotFound', values);
}

function formatInspectionRows(
  rows: string[],
  emptyText: string,
  t: TranslateFn
): string {
  if (rows.length === 0) {
    return emptyText;
  }
  if (rows.length <= MAX_PERMISSION_INSPECTION_LINES) {
    return rows.join('\n');
  }
  return [
    ...rows.slice(0, MAX_PERMISSION_INSPECTION_LINES),
    t('core.permission.outputTruncated', { limit: MAX_PERMISSION_INSPECTION_LINES })
  ].join('\n');
}

function formatAssignmentRow(row: RoleAssignmentSummary): string {
  return joinFields([
    `principal=${formatUserLabel(row.principalWid, row.principalDisplayName)}`,
    `role=${row.roleName}`,
    `scope=${row.scopeName}(${row.scopeId})`,
    'source=roleAssignment',
    row.grantedByWid ? `grantedBy=${formatUserLabel(row.grantedByWid, row.grantedByDisplayName)}` : undefined,
    `created=${row.createdAt.toISOString()}`,
    row.expiresAt ? `expires=${row.expiresAt.toISOString()}` : undefined
  ]);
}

function formatOverrideRow(row: PermissionOverrideSummary): string {
  return joinFields([
    `principal=${formatUserLabel(row.principalWid, row.principalDisplayName)}`,
    `permission=${row.permissionAction}`,
    `effect=${row.effect.toLowerCase()}`,
    `scope=${row.scopeName}(${row.scopeId})`,
    `created=${row.createdAt.toISOString()}`,
    row.expiresAt ? `expires=${row.expiresAt.toISOString()}` : undefined
  ]);
}

function formatEffectivePermissions(
  summary: EffectivePermissionSummary,
  t: TranslateFn
): string {
  switch (summary.kind) {
    case 'principal-not-found':
      return t('core.permission.principalNotFound', { targetWid: summary.targetWid });
    case 'scope-not-found':
      return t('core.permission.scopeNotFound', { scopeId: summary.scopeId });
    case 'ok':
      return [
        `principal=${formatUserLabel(summary.principalWid, summary.principalDisplayName)}`,
        `scope=${summary.scopeName}(${summary.scopeId})`,
        `broadAccess=${[
          summary.actorIsOwner ? 'owner' : undefined,
          summary.actorIsSubowner ? 'subowner' : undefined,
          summary.actorHasBotAdminAccessPlane ? 'bot_admin' : undefined
        ].filter(Boolean).join(', ') || 'none'}`,
        `roles=${formatList(summary.roles)}`,
        `roleAllows=${formatList(summary.roleAllows)}`,
        `overrideAllows=${formatList(summary.overrideAllows)}`,
        `overrideDenies=${formatList(summary.overrideDenies)}`,
        `effectiveAllow=${formatList(summary.effectiveAllows)}`,
        `effectiveDeny=${formatList(summary.effectiveDenies)}`,
        `notGranted=${formatList(summary.notGranted)}`,
        `conflicts=${formatList(summary.conflicts)}`
      ].join('\n');
  }
}

function formatList(values: string[]): string {
  return values.length > 0 ? values.join(', ') : 'none';
}

function joinFields(fields: Array<string | undefined>): string {
  return fields.filter((field): field is string => Boolean(field)).join(' ');
}

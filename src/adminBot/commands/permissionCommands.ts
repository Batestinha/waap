import type { CommandContext, CommandRouter } from '../router/commandRouter';
import type { CommandTargetSpec } from '../router/commandMetadata';
import { formatUserLabel } from '../../platform/identity/userLabel';
import type { TranslateFn } from '../../platform/i18n';
import type {
  EffectivePermissionSummary,
  PermissionInspectionFilter,
  PermissionManager,
  PermissionOverrideSummary,
  RoleAssignmentSummary
} from '../../platform/governance/permissions/permissionManager';

const MAX_PERMISSION_INSPECTION_LINES = 80;
const PERMISSION_ACTION_TARGET: CommandTargetSpec = { kind: 'permission', position: 0 };
const SCOPE_FLAG_TARGET: CommandTargetSpec = {
  kind: 'scope',
  flag: ['scope', 'scope-id'],
  fallback: 'current_scope'
};
const SCOPE_AT_POSITION_1: CommandTargetSpec = { ...SCOPE_FLAG_TARGET, position: 1 };

export function registerPermissionCommands(router: CommandRouter, permissions: PermissionManager): void {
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
        ].filter(Boolean).join(', ') || 'none'}`,
        `roles=${formatList(summary.roles)}`,
        `roleAllows=${formatList(summary.roleAllows)}`,
        `overrideAllows=${formatList(summary.overrideAllows)}`,
        `overrideDenies=${formatList(summary.overrideDenies)}`,
        `effectiveAllow=${formatList(summary.effectiveAllows)}`,
        `effectiveDeny=${formatList(summary.effectiveDenies)}`,
        `notGranted=${formatList(summary.notGranted)}`,
        `suspended=${formatList(summary.suspended.map((entry) => entry.action))}`,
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

import type { CommandRouter } from '../../router/commandRouter';
import { UserLabelService } from '../../identity/userLabel';
import type { PermissionManager } from './permissionManager';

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
      usage: '/pm grant @user role_name',
      descriptionKey: 'core.help.description.permissionGrant'
    }
  }, async ({ message, command, transport, scopeId, t }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    const roleName = command.args.find((arg) => !arg.includes('@') && arg !== targetWid);
    if (!targetWid || !roleName) {
      return { handled: true, text: t('core.permission.usageGrant') };
    }
    await permissions.grantRole({
      actorWid: message.senderWid,
      targetWid,
      roleName,
      ...(scopeId ? { scopeId } : {})
    });
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: t('core.permission.granted', { roleName, targetLabel }) };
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
      usage: '/pm revoke @user role_name',
      descriptionKey: 'core.help.description.permissionRevoke'
    }
  }, async ({ message, command, transport, scopeId, t }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    const roleName = command.args.find((arg) => !arg.includes('@') && arg !== targetWid);
    if (!targetWid || !roleName) {
      return { handled: true, text: t('core.permission.usageRevoke') };
    }
    const count = await permissions.revokeRole({
      actorWid: message.senderWid,
      targetWid,
      roleName,
      ...(scopeId ? { scopeId } : {})
    });
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: t('core.permission.revoked', { count, targetLabel }) };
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
      usage: '/pm who-can permission.action',
      descriptionKey: 'core.help.description.permissionWhoCan'
    }
  }, async ({ command, scopeId, t }) => {
    const action = command.args[0];
    if (!action) {
      return { handled: true, text: t('core.permission.usageWhoCan') };
    }
    const rows = await permissions.whoCan(action, scopeId);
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
      usage: '/pm why permission.action [@target]',
      descriptionKey: 'core.help.description.permissionWhy'
    }
  }, async ({ message, command, scopeId, t }) => {
    const targetWid = command.mentions[0];
    const action = command.args[0];
    if (!action) {
      return { handled: true, text: t('core.permission.usageWhy') };
    }
    return { handled: true, text: await permissions.why(message.senderWid, action, scopeId, targetWid) };
  });

  router.register('pm', 'simulate', {
    ...admin,
    permission: 'permission.inspect',
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.permissions',
      familyOrder: 70,
      order: 70,
      usage: '/pm simulate permission.action [@target]',
      descriptionKey: 'core.help.description.permissionSimulate'
    }
  }, async ({ message, command, scopeId, t }) => {
    const targetWid = command.mentions[0];
    const action = command.args[0];
    if (!action) {
      return { handled: true, text: t('core.permission.usageSimulate') };
    }
    return { handled: true, text: await permissions.why(message.senderWid, action, scopeId, targetWid) };
  });
}

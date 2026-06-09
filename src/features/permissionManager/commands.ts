import type { CommandRouter } from '../../router/commandRouter';
import type { PermissionManager } from './permissionManager';

export function registerPermissionCommands(router: CommandRouter, permissions: PermissionManager): void {
  router.register('whoami', '*', { plane: 'system', interaction: 'either_same_chat' }, async ({ message, scopeId }) => ({
    handled: true,
    text: `wid=${message.senderWid}\nchat=${message.chatId}\ncontext=${message.context}\nscope=${scopeId ?? 'global'}`
  }));

  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    featureId: 'permissions.core',
    auditAction: 'permission.admin'
  };

  router.register('pm', 'roles', admin, async () => {
    await permissions.seedDefaults();
    const roles = await permissions.listRoles();
    return { handled: true, text: roles.map((role) => `${role.name}: ${role.description}`).join('\n') };
  });

  router.register('pm', 'grant', { ...admin, permission: 'permission.grant', dangerous: true }, async ({ message, command, scopeId }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    const roleName = command.args.find((arg) => !arg.includes('@') && arg !== targetWid);
    if (!targetWid || !roleName) {
      return { handled: true, text: 'Usage: /pm grant @user role_name' };
    }
    await permissions.grantRole({
      actorWid: message.senderWid,
      targetWid,
      roleName,
      ...(scopeId ? { scopeId } : {})
    });
    return { handled: true, text: `Granted ${roleName} to ${targetWid}.` };
  });

  router.register('pm', 'revoke', { ...admin, permission: 'permission.revoke', dangerous: true }, async ({ message, command, scopeId }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    const roleName = command.args.find((arg) => !arg.includes('@') && arg !== targetWid);
    if (!targetWid || !roleName) {
      return { handled: true, text: 'Usage: /pm revoke @user role_name' };
    }
    const count = await permissions.revokeRole({
      actorWid: message.senderWid,
      targetWid,
      roleName,
      ...(scopeId ? { scopeId } : {})
    });
    return { handled: true, text: `Revoked ${count} assignment(s).` };
  });

  router.register('pm', 'matrix', { ...admin, permission: 'permission.inspect' }, async () => {
    await permissions.seedDefaults();
    return { handled: true, text: await permissions.permissionMatrix() };
  });

  router.register('pm', 'who-can', { ...admin, permission: 'permission.inspect' }, async ({ command, scopeId }) => {
    const action = command.args[0];
    if (!action) {
      return { handled: true, text: 'Usage: /pm who-can permission.action' };
    }
    const rows = await permissions.whoCan(action, scopeId);
    return { handled: true, text: rows.length > 0 ? rows.join('\n') : `No assignments grant ${action}.` };
  });

  router.register('pm', 'why', { ...admin, permission: 'permission.inspect' }, async ({ message, command, scopeId }) => {
    const targetWid = command.mentions[0];
    const action = command.args[0];
    if (!action) {
      return { handled: true, text: 'Usage: /pm why permission.action [@target]' };
    }
    return { handled: true, text: await permissions.why(message.senderWid, action, scopeId, targetWid) };
  });

  router.register('pm', 'simulate', { ...admin, permission: 'permission.inspect' }, async ({ message, command, scopeId }) => {
    const targetWid = command.mentions[0];
    const action = command.args[0];
    if (!action) {
      return { handled: true, text: 'Usage: /pm simulate permission.action [@target]' };
    }
    return { handled: true, text: await permissions.why(message.senderWid, action, scopeId, targetWid) };
  });
}

import type { CommandRouter } from '../../router/commandRouter';
import type { PermissionManager } from '../permissionManager/permissionManager';
import type { ModerationManager } from './moderationManager';

function reasonFromArgs(args: string[], targetWid?: string): string {
  return args.filter((arg) => arg !== targetWid && arg.toUpperCase() !== 'CONFIRM').join(' ') || 'No reason provided';
}

export function registerModerationCommands(input: {
  router: CommandRouter;
  moderation: ModerationManager;
  permissions: PermissionManager;
}): void {
  const groupAdmin = {
    plane: 'group_operation' as const,
    interaction: 'group_same_chat' as const,
    requiredAccessPlane: 'group_admin' as const,
    featureId: 'moderation.core',
    auditAction: 'moderation.command'
  };

  input.router.register('mod', 'warn', {
    ...groupAdmin,
    permission: 'mod.warn',
    help: {
      family: 'Moderation',
      familyOrder: 110,
      order: 10,
      usage: '/mod warn @user reason',
      description: 'Record a warning for a group member.'
    }
  }, async ({ message, command, scopeId }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: 'Usage: /mod warn @user reason' };
    }
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const id = await input.moderation.warn({
      actorWid: message.senderWid,
      targetWid,
      scopeId: effectiveScopeId,
      chatId: message.chatId,
      reason: reasonFromArgs(command.args, targetWid)
    });
    return { handled: true, text: `Warning recorded: ${id}` };
  });

  input.router.register('mod', 'remove', {
    ...groupAdmin,
    permission: 'mod.remove_member',
    dangerous: true,
    help: {
      family: 'Moderation',
      familyOrder: 110,
      order: 20,
      usage: '/mod remove @user reason CONFIRM',
      description: 'Remove a participant through bot-mediated moderation.'
    }
  }, async ({ message, command, transport, scopeId }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: 'Usage: /mod remove @user reason CONFIRM' };
    }
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const id = await input.moderation.remove({
      actorWid: message.senderWid,
      targetWid,
      scopeId: effectiveScopeId,
      chatId: message.chatId,
      reason: reasonFromArgs(command.args, targetWid),
      confirmed: command.args.some((arg) => arg.toUpperCase() === 'CONFIRM'),
      transport
    });
    return { handled: true, text: `Member removal applied: ${id}` };
  });

  input.router.register('mod', 'revoke-invite', {
    ...groupAdmin,
    permission: 'mod.revoke_invite',
    dangerous: true,
    help: {
      family: 'Moderation',
      familyOrder: 110,
      order: 30,
      usage: '/mod revoke-invite CONFIRM',
      description: 'Revoke and regenerate the group invite link.'
    }
  }, async ({ message, command, transport, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const code = await input.moderation.revokeInvite({
      actorWid: message.senderWid,
      scopeId: effectiveScopeId,
      chatId: message.chatId,
      confirmed: command.args.some((arg) => arg.toUpperCase() === 'CONFIRM'),
      transport
    });
    return { handled: true, text: code ? 'Invite revoked and regenerated.' : 'Invite revoke requested; adapter returned no code.' };
  });

  input.router.register('mod', 'lock', {
    ...groupAdmin,
    permission: 'mod.lock_group',
    dangerous: true,
    help: {
      family: 'Moderation',
      familyOrder: 110,
      order: 40,
      usage: '/mod lock CONFIRM',
      description: 'Restrict group messages to admins.'
    }
  }, async ({ message, command, transport, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    await input.moderation.setMessagesLock({
      actorWid: message.senderWid,
      scopeId: effectiveScopeId,
      chatId: message.chatId,
      enabled: true,
      confirmed: command.args.some((arg) => arg.toUpperCase() === 'CONFIRM'),
      transport
    });
    return { handled: true, text: 'Group messages locked to admins.' };
  });

  input.router.register('mod', 'unlock', {
    ...groupAdmin,
    permission: 'mod.unlock_group',
    dangerous: true,
    help: {
      family: 'Moderation',
      familyOrder: 110,
      order: 50,
      usage: '/mod unlock CONFIRM',
      description: 'Allow all participants to send group messages.'
    }
  }, async ({ message, command, transport, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    await input.moderation.setMessagesLock({
      actorWid: message.senderWid,
      scopeId: effectiveScopeId,
      chatId: message.chatId,
      enabled: false,
      confirmed: command.args.some((arg) => arg.toUpperCase() === 'CONFIRM'),
      transport
    });
    return { handled: true, text: 'Group messages unlocked.' };
  });

  input.router.register('mod', 'info-lock', {
    ...groupAdmin,
    permission: 'mod.lock_group',
    dangerous: true,
    help: {
      family: 'Moderation',
      familyOrder: 110,
      order: 60,
      usage: '/mod info-lock [off] CONFIRM',
      description: 'Toggle group info editing restrictions.'
    }
  }, async ({ message, command, transport, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const enabled = command.args[0] !== 'off';
    await input.moderation.setInfoLock({
      actorWid: message.senderWid,
      scopeId: effectiveScopeId,
      chatId: message.chatId,
      enabled,
      confirmed: command.args.some((arg) => arg.toUpperCase() === 'CONFIRM'),
      transport
    });
    return { handled: true, text: `Group info lock ${enabled ? 'enabled' : 'disabled'}.` };
  });

  input.router.register('mod', 'approve-join', {
    ...groupAdmin,
    dangerous: true,
    help: {
      family: 'Moderation',
      familyOrder: 110,
      order: 70,
      usage: '/mod approve-join',
      description: 'Approve a pending join request when supported.'
    }
  }, async () => ({
    handled: true,
    text: 'Join approval is adapter-dependent and is a TODO in this MVP.'
  }));

  input.router.register('mod', 'reject-join', {
    ...groupAdmin,
    dangerous: true,
    help: {
      family: 'Moderation',
      familyOrder: 110,
      order: 80,
      usage: '/mod reject-join',
      description: 'Reject a pending join request when supported.'
    }
  }, async () => ({
    handled: true,
    text: 'Join rejection is adapter-dependent and is a TODO in this MVP.'
  }));
}

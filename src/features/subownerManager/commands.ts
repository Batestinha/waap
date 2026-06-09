import type { CommandRouter } from '../../router/commandRouter';
import type { SubownerManager } from './subownerManager';

export function registerSubownerCommands(router: CommandRouter, subownerManager: SubownerManager): void {
  router.register('so', 'list', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'subowner.list',
    help: {
      family: 'Subowners',
      familyOrder: 30,
      order: 10,
      usage: '/so list',
      description: 'List active subowners.'
    }
  }, async ({ message }) => {
    await subownerManager.assertSubowner(message.senderWid);
    const subowners = await subownerManager.listSubowners();
    if (subowners.length === 0) {
      return { handled: true, text: 'No active subowners.' };
    }
    return {
      handled: true,
      text: subowners
        .map((subowner, index) => `${index + 1}) ${subowner.displayName ?? subowner.wid} (${subowner.wid})`)
        .join('\n')
    };
  });

  router.register('so', 'revoke', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'subowner.revoked',
    dangerous: true,
    help: {
      family: 'Subowners',
      familyOrder: 30,
      order: 20,
      usage: '/so revoke @user [CONFIRM]',
      description: 'Revoke a subowner through subowner controls.'
    }
  }, async ({ message, command }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    const confirmed = command.args.some((arg) => arg.toUpperCase() === 'CONFIRM');
    if (!targetWid) {
      return { handled: true, text: 'Usage: /so revoke @user [CONFIRM]' };
    }

    const result = await subownerManager.revokeSubowner(message.senderWid, targetWid, confirmed);
    return {
      handled: true,
      text: result.ok ? `Subowner revoked: ${targetWid}` : result.reason ?? 'Subowner revoke failed.'
    };
  });

  router.register('so', 'audit', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'subowner.audit',
    help: {
      family: 'Subowners',
      familyOrder: 30,
      order: 30,
      usage: '/so audit',
      description: 'Show recent subowner audit activity.'
    }
  }, async ({ message }) => {
    await subownerManager.assertSubowner(message.senderWid);
    const rows = await subownerManager.recentAudit();
    if (rows.length === 0) {
      return { handled: true, text: 'No subowner audit entries yet.' };
    }
    return {
      handled: true,
      text: rows.map((row) => `${row.createdAt.toISOString()} ${row.action} actor=${row.actorWid ?? 'system'}`).join('\n')
    };
  });
}

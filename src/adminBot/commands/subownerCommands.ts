import type { CommandRouter } from '../router/commandRouter';
import { UserLabelService, formatUserLabel } from '../../platform/identity/userLabel';
import type { SubownerManager } from '../../platform/governance/subowners/subownerManager';

export function registerSubownerCommands(router: CommandRouter, subownerManager: SubownerManager): void {
  const userLabels = new UserLabelService();
  const subownerPrincipal = 'active_subowner' as const;

  router.register('so', 'list', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: subownerPrincipal,
    auditAction: 'subowner.list',
    mutation: 'none',
    help: {
      familyKey: 'core.help.family.subowners',
      familyOrder: 30,
      order: 10,
      usage: '/so list',
      descriptionKey: 'core.help.description.subownerList'
    }
  }, async ({ message, t }) => {
    await subownerManager.assertSubowner(message.senderWid);
    const subowners = await subownerManager.listSubowners();
    if (subowners.length === 0) {
      return { handled: true, text: t('core.subowner.noneActive'), messageSlot: { key: 'core.subowner.noneActive' } };
    }
    return {
      handled: true,
      text: subowners
        .map((subowner, index) => `${index + 1}) ${formatUserLabel(subowner.wid, subowner.displayName)}`)
        .join('\n')
    };
  });

  router.register('so', 'revoke', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: subownerPrincipal,
    auditAction: 'subowner.revoked',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.subowners',
      familyOrder: 30,
      order: 20,
      usage: '/so revoke @user [CONFIRM]',
      descriptionKey: 'core.help.description.subownerRevoke'
    }
  }, async ({ message, command, transport, t }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    const confirmed = command.args.some((arg) => arg.toUpperCase() === 'CONFIRM');
    if (!targetWid) {
      return { handled: true, text: t('core.subowner.usageRevoke'), messageSlot: { key: 'core.subowner.usageRevoke' } };
    }

    const result = await subownerManager.revokeSubowner(message.senderWid, targetWid, confirmed);
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return {
      handled: true,
      text: result.ok ? t('core.subowner.revoked', { targetLabel }) : result.reason ?? t('core.subowner.revokeFailed')
    };
  });

  router.register('so', 'audit', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: subownerPrincipal,
    auditAction: 'subowner.audit',
    mutation: 'none',
    help: {
      familyKey: 'core.help.family.subowners',
      familyOrder: 30,
      order: 30,
      usage: '/so audit',
      descriptionKey: 'core.help.description.subownerAudit'
    }
  }, async ({ message, transport, t }) => {
    await subownerManager.assertSubowner(message.senderWid);
    const rows = await subownerManager.recentAudit();
    if (rows.length === 0) {
      return { handled: true, text: t('core.subowner.noAudit'), messageSlot: { key: 'core.subowner.noAudit' } };
    }
    const labels = await userLabels.labels(rows.flatMap((row) => row.actorWid ? [row.actorWid] : []), transport);
    return {
      handled: true,
      text: rows.map((row) => `${row.createdAt.toISOString()} ${row.action} actor=${row.actorWid ? labels.get(row.actorWid) ?? row.actorWid : t('core.subowner.auditSystemActor')}`).join('\n')
    };
  });
}

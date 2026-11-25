import { PollSelectionRule } from '@prisma/client';
import type { CommandRouter } from '../router/commandRouter';
import type { FlowEngine, FlowPromptLockHandler } from '../flows/flowEngine';
import { UserLabelService } from '../../platform/identity/userLabel';
import type { TranslateFn } from '../../platform/i18n';
import { OWNER_ONBOARDING_DECISION_PURPOSE, type OwnerManager } from '../../platform/governance/owners/ownerManager';
import { requireStableIdentityAddress, type MessageActor } from '../../platform/identity/messageActor';

export function registerOwnerCommands(
  router: CommandRouter,
  ownerManager: OwnerManager,
  flowEngine: FlowEngine,
  onFlowPromptLock: FlowPromptLockHandler
): void {
  const userLabels = new UserLabelService();
  const ownerDecisionPrincipals = ['bound_owner', 'active_subowner'] as const;

  router.register('om', 'new-owner', {
    plane: 'system',
    interaction: 'private_same_chat',
    auditAction: 'owner.new_owner_session.requested',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.ownerOnboarding',
      familyOrder: 10,
      order: 10,
      usage: '/om new-owner',
      descriptionKey: 'core.help.description.ownerNewOwner',
      knownTypes: ['bot_admin', 'bot_group', 'bot_contact']
    }
  }, async ({ message, transport, t }) => {
    if (!(await transport.isKnownContact(message.senderWid))) {
      return { handled: true, response: { kind: 'none' } };
    }
    const ownerWid = await ownerManager.getOwnerWid();
    if (!ownerWid) {
      return { handled: true, text: t('core.owner.notBound'), messageSlot: { key: 'core.owner.notBound' } };
    }
    const result = await ownerManager.requestNewOwnerSession(message.senderWid);
    if (result.status === 'blocked') {
      return { handled: true, text: t('core.owner.onboardingBlocked'), messageSlot: { key: 'core.owner.onboardingBlocked' } };
    }
    if (result.status === 'duplicate') {
      return {
        handled: true,
        text: t('core.owner.duplicateRequest', {
          sessionId: result.session.sessionId,
          expiresAt: result.session.expiresAt
        }), messageSlot: { key: 'core.owner.duplicateRequest' }
      };
    }
    if (result.status === 'cooldown') {
      return {
        handled: true,
        text: t('core.owner.cooldown', { retryAfter: result.retryAfter }), messageSlot: { key: 'core.owner.cooldown' }
      };
    }

    const { session } = result;
    const ownerRecipients = await ownerManager.listOwnerDecisionRecipients();
    const requesterLabel = await userLabels.label({
      wid: message.senderWid,
      displayName: message.senderDisplayName,
      transport
    });
    const pollQuestion = buildOwnerFlowPromptQuestion({
      requesterLabel,
      requesterWid: message.senderWid,
      sessionId: session.sessionId,
      t
    });
    await flowEngine.promptChoice({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectType: 'OwnerOtpSession',
      subjectId: session.sessionId,
      question: pollQuestion,
      options: [
        { id: 'approve', label: t('core.owner.pollApprove') },
        { id: 'refuse', label: t('core.owner.pollRefuse') },
        { id: 'block', label: t('core.owner.pollBlock') }
      ],
      recipientWids: ownerRecipients.map((recipient) => recipient.wid),
      eligibleVoterIdentityIds: ownerRecipients.map((recipient) => recipient.identityId),
      selectionRule: PollSelectionRule.SINGLE,
      minSelections: 1,
      maxSelections: 1,
      expiresAt: session.expiresAt,
      t
    }, transport);
    return { handled: true, text: t('core.owner.requestSent'), messageSlot: { key: 'core.owner.requestSent' } };
  });

  router.register('om', 'accept', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: ownerDecisionPrincipals,
    auditAction: 'owner.new_owner_session.accepted',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.ownerManagement',
      familyOrder: 20,
      order: 10,
      usage: '/om accept sessionId',
      descriptionKey: 'core.help.description.ownerAccept'
    }
  }, async ({ message, command, transport, t }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: t('core.owner.usageAccept'), messageSlot: { key: 'core.owner.usageAccept' } };
    }
    const result = await flowEngine.lockPromptBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      optionIds: ['approve'],
      transport,
      source: 'command',
      t
    });
    if (!result.handled) {
      return { handled: true, text: t('core.owner.noActiveSession'), messageSlot: { key: 'core.owner.noActiveSession' } };
    }
    if (!result.locked) {
      return { handled: true, text: t('core.owner.requestNoLongerAwaitingDecision'), messageSlot: { key: 'core.owner.requestNoLongerAwaitingDecision' } };
    }
    await onFlowPromptLock(result.lock, transport);
    return { handled: true, text: t('core.owner.approved'), messageSlot: { key: 'core.owner.approved' } };
  });

  router.register('om', 'refuse', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: ownerDecisionPrincipals,
    auditAction: 'owner.new_owner_session.refused',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.ownerManagement',
      familyOrder: 20,
      order: 20,
      usage: '/om refuse sessionId',
      descriptionKey: 'core.help.description.ownerRefuse'
    }
  }, async ({ message, command, transport, t }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: t('core.owner.usageRefuse'), messageSlot: { key: 'core.owner.usageRefuse' } };
    }
    const result = await flowEngine.lockPromptBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      optionIds: ['refuse'],
      transport,
      source: 'command',
      t
    });
    if (!result.handled) {
      return { handled: true, text: t('core.owner.noActiveSession'), messageSlot: { key: 'core.owner.noActiveSession' } };
    }
    if (!result.locked) {
      return { handled: true, text: t('core.owner.requestNoLongerAwaitingDecision'), messageSlot: { key: 'core.owner.requestNoLongerAwaitingDecision' } };
    }
    await onFlowPromptLock(result.lock, transport);
    return { handled: true, text: t('core.owner.refused'), messageSlot: { key: 'core.owner.refused' } };
  });

  router.register('om', 'block', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: ownerDecisionPrincipals,
    auditAction: 'owner.new_owner_session.blocked',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.ownerManagement',
      familyOrder: 20,
      order: 30,
      usage: '/om block sessionId',
      descriptionKey: 'core.help.description.ownerBlock'
    }
  }, async ({ message, command, transport, t }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: t('core.owner.usageBlock'), messageSlot: { key: 'core.owner.usageBlock' } };
    }
    const result = await flowEngine.lockPromptBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      optionIds: ['block'],
      transport,
      source: 'command',
      t
    });
    if (!result.handled) {
      return { handled: true, text: t('core.owner.noActiveSession'), messageSlot: { key: 'core.owner.noActiveSession' } };
    }
    if (!result.locked) {
      return { handled: true, text: t('core.owner.requestNoLongerAwaitingDecision'), messageSlot: { key: 'core.owner.requestNoLongerAwaitingDecision' } };
    }
    await onFlowPromptLock(result.lock, transport);
    return { handled: true, text: t('core.owner.blocked'), messageSlot: { key: 'core.owner.blocked' } };
  });

  router.register('om', 'unblock', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: ownerDecisionPrincipals,
    auditAction: 'owner.new_owner_requester.unblocked',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.ownerManagement',
      familyOrder: 20,
      order: 35,
      usage: '/om unblock @user',
      descriptionKey: 'core.help.description.ownerUnblock'
    }
  }, async ({ command, transport, actor, t }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: t('core.owner.usageUnblock'), messageSlot: { key: 'core.owner.usageUnblock' } };
    }
    const unblocked = await ownerManager.unblockNewOwnerRequester(ownerIdentityId(actor), targetWid);
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: unblocked ? t('core.owner.unblocked', { targetLabel }) : t('core.owner.targetNotBlocked') };
  });

  router.register('om', 'list', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: ownerDecisionPrincipals,
    auditAction: 'owner.list',
    mutation: 'none',
    help: {
      familyKey: 'core.help.family.ownerManagement',
      familyOrder: 20,
      order: 40,
      usage: '/om list',
      descriptionKey: 'core.help.description.ownerList'
    }
  }, async ({ t }) => {
    const rows = await ownerManager.listOwnerState();
    return { handled: true, text: rows.length ? rows.join('\n') : t('core.owner.emptyState') };
  });

  router.register('om', 'revoke', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: 'bound_owner',
    auditAction: 'owner.subowner.revoked',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.ownerManagement',
      familyOrder: 20,
      order: 50,
      usage: '/om revoke @user',
      descriptionKey: 'core.help.description.ownerRevoke'
    }
  }, async ({ command, transport, actor, t }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: t('core.owner.usageRevoke'), messageSlot: { key: 'core.owner.usageRevoke' } };
    }
    const revoked = await ownerManager.revokeSubownerByOwner(ownerIdentityId(actor), targetWid);
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: revoked ? t('core.owner.revoked', { targetLabel }) : t('core.owner.targetNotSubowner') };
  });

}

function ownerIdentityId(actor: MessageActor | undefined): string {
  if (!actor) {
    throw new Error('Authoritative owner identity is required.');
  }
  return requireStableIdentityAddress(actor).identityId;
}

export function buildOwnerFlowPromptQuestion(input: {
  requesterLabel: string;
  requesterWid: string;
  sessionId: string;
  t: TranslateFn;
}): string {
  return input.t('core.owner.pollQuestion', {
    requesterLabel: input.requesterLabel,
    requesterWid: input.requesterWid,
    sessionId: input.sessionId
  });
}

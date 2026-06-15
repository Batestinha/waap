import { PollSelectionRule } from '@prisma/client';
import type { CommandRouter } from '../router/commandRouter';
import type { ParsedCommand } from '../router/commandParser';
import { parseCommand } from '../router/commandParser';
import { dispatchCommandResponse } from '../router/responseDispatcher';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
import type { DecisionPollManager } from '../../platform/decisionPolls/decisionPollManager';
import type { DecisionPollLockHandler } from '../../platform/decisionPolls/decisionPollLockDispatcher';
import { UserLabelService } from '../../platform/identity/userLabel';
import { actorIdentityWids, type MessageActor } from '../../platform/identity/messageActor';
import type { TranslateFn } from '../../platform/i18n';
import { isOtpCode } from '../../platform/governance/owners/otp';
import { OWNER_ONBOARDING_DECISION_PURPOSE, type OwnerManager } from '../../platform/governance/owners/ownerManager';
import type { OutboxService } from '../../platform/outbox/outboxService';
import type { BotJobQueue } from '../../platform/jobs/queue';

export function registerOwnerCommands(
  router: CommandRouter,
  ownerManager: OwnerManager,
  decisionPolls: DecisionPollManager,
  onDecisionPollLock: DecisionPollLockHandler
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
      return { handled: true, text: t('core.owner.notBound') };
    }
    const result = await ownerManager.requestNewOwnerSession(message.senderWid);
    if (result.status === 'blocked') {
      return { handled: true, text: t('core.owner.onboardingBlocked') };
    }
    if (result.status === 'duplicate') {
      return {
        handled: true,
        text: t('core.owner.duplicateRequest', {
          sessionId: result.session.sessionId,
          expiresAt: result.session.expiresAt
        })
      };
    }
    if (result.status === 'cooldown') {
      return {
        handled: true,
        text: t('core.owner.cooldown', { retryAfter: result.retryAfter })
      };
    }

    const { session } = result;
    const ownerRecipients = await ownerManager.listOwnerDecisionRecipientWids();
    const requesterLabel = await userLabels.label({
      wid: message.senderWid,
      displayName: message.senderDisplayName,
      transport
    });
    const pollQuestion = buildOwnerDecisionPollQuestion({
      requesterLabel,
      requesterWid: message.senderWid,
      sessionId: session.sessionId,
      t
    });
    await decisionPolls.prompt({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectType: 'OwnerOtpSession',
      subjectId: session.sessionId,
      question: pollQuestion,
      options: [
        { id: 'approve', label: t('core.owner.pollApprove') },
        { id: 'refuse', label: t('core.owner.pollRefuse') },
        { id: 'block', label: t('core.owner.pollBlock') }
      ],
      recipientWids: ownerRecipients,
      eligibleVoterWids: ownerRecipients,
      selectionRule: PollSelectionRule.SINGLE,
      minSelections: 1,
      maxSelections: 1,
      expiresAt: session.expiresAt
    }, transport);
    return { handled: true, text: t('core.owner.requestSent') };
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
  }, async ({ message, command, transport, actor, t }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: t('core.owner.usageAccept') };
    }
    const result = await decisionPolls.lockBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      voterWids: actorIdentityWids(actor ?? message.senderWid),
      optionIds: ['approve'],
      transport,
      source: 'command'
    });
    if (!result.handled) {
      return { handled: true, text: t('core.owner.noActiveSession') };
    }
    if (!result.locked) {
      return { handled: true, text: t('core.owner.requestNoLongerAwaitingDecision') };
    }
    await onDecisionPollLock(result.lock, transport);
    return { handled: true, text: t('core.owner.approved') };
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
  }, async ({ message, command, transport, actor, t }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: t('core.owner.usageRefuse') };
    }
    const result = await decisionPolls.lockBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      voterWids: actorIdentityWids(actor ?? message.senderWid),
      optionIds: ['refuse'],
      transport,
      source: 'command'
    });
    if (!result.handled) {
      return { handled: true, text: t('core.owner.noActiveSession') };
    }
    if (!result.locked) {
      return { handled: true, text: t('core.owner.requestNoLongerAwaitingDecision') };
    }
    await onDecisionPollLock(result.lock, transport);
    return { handled: true, text: t('core.owner.refused') };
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
  }, async ({ message, command, transport, actor, t }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: t('core.owner.usageBlock') };
    }
    const result = await decisionPolls.lockBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      voterWids: actorIdentityWids(actor ?? message.senderWid),
      optionIds: ['block'],
      transport,
      source: 'command'
    });
    if (!result.handled) {
      return { handled: true, text: t('core.owner.noActiveSession') };
    }
    if (!result.locked) {
      return { handled: true, text: t('core.owner.requestNoLongerAwaitingDecision') };
    }
    await onDecisionPollLock(result.lock, transport);
    return { handled: true, text: t('core.owner.blocked') };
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
  }, async ({ message, command, transport, actor, t }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: t('core.owner.usageUnblock') };
    }
    const unblocked = await ownerManager.unblockNewOwnerRequester(actor ?? message.senderWid, targetWid);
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
  }, async ({ message, command, transport, actor, t }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: t('core.owner.usageRevoke') };
    }
    const revoked = await ownerManager.revokeSubownerByOwner(actor ?? message.senderWid, targetWid);
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: revoked ? t('core.owner.revoked', { targetLabel }) : t('core.owner.targetNotSubowner') };
  });

  router.register('claim', '*', {
    plane: 'system',
    interaction: 'private_same_chat',
    auditAction: 'subowner.claim.attempt',
    mutation: 'durable',
    help: {
      familyKey: 'core.help.family.ownerOnboarding',
      familyOrder: 10,
      order: 20,
      usage: '/claim code',
      descriptionKey: 'core.help.description.claim',
      hidden: true
    }
  }, async ({ message, command, transport, t }) => {
    const code = command.subcommand ?? command.args[0];
    const result = await ownerManager.claimSubowner(code ?? '', message.senderWid, message.context === 'private');
    if (!result.ok) {
      return { handled: true, text: result.reason ?? t('core.owner.claimFailed') };
    }

    await transport.sendText(message.chatId, t('core.owner.claimAccepted'));
    if (result.ownerWid && result.ownerWid !== message.chatId) {
      const requesterLabel = await userLabels.label({
        wid: message.senderWid,
        displayName: message.senderDisplayName,
        transport
      });
      await transport.sendText(result.ownerWid, t('core.owner.claimNotification', { requesterLabel }));
    }
    return { handled: true };
  });
}

export function parseBareClaim(message: NormalizedMessage): string | null {
  const body = message.body.trim();
  if (message.context !== 'private') {
    return null;
  }
  if (isOtpCode(body)) {
    return body;
  }
  const claimMatch = body.match(/^\/claim\s+(\d{9})$/i);
  return claimMatch?.[1] ?? null;
}

export function buildClaimCompatibilityCommand(input: string, mentions: string[] = []): ParsedCommand {
  const parsed = parseCommand(input, mentions);
  if (parsed?.namespace === 'claim') {
    return parsed;
  }

  const claimInput = input.trim();
  return {
    namespace: 'claim',
    subcommand: claimInput,
    args: [],
    rawArgs: claimInput,
    mentions: [...new Set(mentions)],
    rawBody: claimInput ? `/claim ${claimInput}` : '/claim'
  };
}

export async function routeClaimCompatibility(input: {
  message: NormalizedMessage;
  claimInput: string;
  commandRouter: CommandRouter;
  transport: TransportAdapter;
  actor?: MessageActor | undefined;
  outbox?: OutboxService | undefined;
  queue?: BotJobQueue | undefined;
}): Promise<void> {
  const command = buildClaimCompatibilityCommand(input.claimInput, input.message.mentionedWids);
  const result = await input.commandRouter.route({
    message: input.message,
    command,
    transport: input.transport,
    actor: input.actor
  });

  await dispatchCommandResponse({
    message: input.message,
    actor: input.actor,
    metadata: result.metadata,
    response: result.response,
    transport: input.transport,
    outbox: input.outbox,
    queue: input.queue
  });
}

export function buildOwnerDecisionPollQuestion(input: {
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

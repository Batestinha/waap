import { PollSelectionRule } from '@prisma/client';
import type { CommandRouter } from '../../router/commandRouter';
import type { NormalizedMessage } from '../../wa/transportTypes';
import type { DecisionPollManager } from '../decisionPolls/decisionPollManager';
import type { DecisionPollLockHandler } from '../decisionPolls/decisionPollLockDispatcher';
import { UserLabelService } from '../../identity/userLabel';
import { actorIdentityWids } from '../../identity/messageActor';
import { isOtpCode } from './otp';
import { OWNER_ONBOARDING_DECISION_PURPOSE, type OwnerManager } from './ownerManager';

export function registerOwnerCommands(
  router: CommandRouter,
  ownerManager: OwnerManager,
  decisionPolls: DecisionPollManager,
  onDecisionPollLock: DecisionPollLockHandler
): void {
  const userLabels = new UserLabelService();

  router.register('om', 'new-owner', {
    plane: 'system',
    interaction: 'private_same_chat',
    auditAction: 'owner.new_owner_session.requested',
    dangerous: true,
    help: {
      family: 'Owner onboarding',
      familyOrder: 10,
      order: 10,
      usage: '/om new-owner',
      description: 'Ask the owner to approve new subowner access.',
      knownTypes: ['bot_admin', 'bot_group', 'bot_contact']
    }
  }, async ({ message, transport }) => {
    if (!(await transport.isKnownContact(message.senderWid))) {
      return { handled: true, response: { kind: 'none' } };
    }
    const ownerWid = await ownerManager.getOwnerWid();
    if (!ownerWid) {
      return { handled: true, text: 'Owner account is not bound yet.' };
    }
    const result = await ownerManager.requestNewOwnerSession(message.senderWid);
    if (result.status === 'blocked') {
      return { handled: true, text: 'Owner onboarding is blocked for this account.' };
    }
    if (result.status === 'duplicate') {
      return {
        handled: true,
        text: `An owner approval request is already active. Session: ${result.session.sessionId}\nExpires at ${result.session.expiresAt.toISOString()}.`
      };
    }
    if (result.status === 'cooldown') {
      return {
        handled: true,
        text: `Please wait before requesting owner approval again. Try again after ${result.retryAfter.toISOString()}.`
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
      sessionId: session.sessionId
    });
    await decisionPolls.prompt({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectType: 'OwnerOtpSession',
      subjectId: session.sessionId,
      question: pollQuestion,
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'refuse', label: 'Refuse' },
        { id: 'block', label: 'Block' }
      ],
      recipientWids: ownerRecipients,
      eligibleVoterWids: ownerRecipients,
      selectionRule: PollSelectionRule.SINGLE,
      minSelections: 1,
      maxSelections: 1,
      expiresAt: session.expiresAt
    }, transport);
    return { handled: true, text: 'Request sent to the owners for approval.' };
  });

  router.register('om', 'accept', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'owner.new_owner_session.accepted',
    dangerous: true,
    help: {
      family: 'Owner management',
      familyOrder: 20,
      order: 10,
      usage: '/om accept sessionId',
      description: 'Approve a pending subowner request.'
    }
  }, async ({ message, command, transport, actor }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: 'Usage: /om accept sessionId' };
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
      return { handled: true, text: 'No active session matched that ID.' };
    }
    if (!result.locked) {
      return { handled: true, text: 'That owner approval request is no longer awaiting a decision.' };
    }
    await onDecisionPollLock(result.lock, transport);
    return { handled: true, text: 'Approved. Requester is now an active subowner.' };
  });

  router.register('om', 'refuse', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'owner.new_owner_session.refused',
    dangerous: true,
    help: {
      family: 'Owner management',
      familyOrder: 20,
      order: 20,
      usage: '/om refuse sessionId',
      description: 'Refuse a pending subowner request.'
    }
  }, async ({ message, command, transport, actor }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: 'Usage: /om refuse sessionId' };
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
      return { handled: true, text: 'No active session matched that ID.' };
    }
    if (!result.locked) {
      return { handled: true, text: 'That owner approval request is no longer awaiting a decision.' };
    }
    await onDecisionPollLock(result.lock, transport);
    return { handled: true, text: 'Refused.' };
  });

  router.register('om', 'block', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'owner.new_owner_session.blocked',
    dangerous: true,
    help: {
      family: 'Owner management',
      familyOrder: 20,
      order: 30,
      usage: '/om block sessionId',
      description: 'Block a pending subowner requester.'
    }
  }, async ({ message, command, transport, actor }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: 'Usage: /om block sessionId' };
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
      return { handled: true, text: 'No active session matched that ID.' };
    }
    if (!result.locked) {
      return { handled: true, text: 'That owner approval request is no longer awaiting a decision.' };
    }
    await onDecisionPollLock(result.lock, transport);
    return { handled: true, text: 'Blocked.' };
  });

  router.register('om', 'unblock', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'owner.new_owner_requester.unblocked',
    help: {
      family: 'Owner management',
      familyOrder: 20,
      order: 35,
      usage: '/om unblock @user',
      description: 'Allow a blocked account to request owner onboarding again.'
    }
  }, async ({ message, command, transport, actor }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: 'Usage: /om unblock @user' };
    }
    const unblocked = await ownerManager.unblockNewOwnerRequester(actor ?? message.senderWid, targetWid);
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: unblocked ? `Unblocked ${targetLabel}.` : 'Target is not blocked for owner onboarding.' };
  });

  router.register('om', 'list', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'owner.list',
    help: {
      family: 'Owner management',
      familyOrder: 20,
      order: 40,
      usage: '/om list',
      description: 'List active subowners and owner approval requests.'
    }
  }, async () => {
    const rows = await ownerManager.listOwnerState();
    return { handled: true, text: rows.length ? rows.join('\n') : 'No active subowners or owner approval requests.' };
  });

  router.register('om', 'revoke', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    requiredAccessPlane: 'bot_admin',
    auditAction: 'owner.subowner.revoked',
    dangerous: true,
    help: {
      family: 'Owner management',
      familyOrder: 20,
      order: 50,
      usage: '/om revoke @user',
      description: 'Revoke an active subowner.'
    }
  }, async ({ message, command, transport, actor }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: 'Usage: /om revoke @user' };
    }
    const revoked = await ownerManager.revokeSubownerByOwner(actor ?? message.senderWid, targetWid);
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return { handled: true, text: revoked ? `Revoked ${targetLabel}.` : 'Target is not an active subowner.' };
  });

  router.register('claim', '*', {
    plane: 'system',
    interaction: 'private_same_chat',
    auditAction: 'subowner.claim.attempt',
    help: {
      family: 'Owner onboarding',
      familyOrder: 10,
      order: 20,
      usage: '/claim code',
      description: 'Claim approved subowner access.',
      hidden: true
    }
  }, async ({ message, command, transport }) => {
    const code = command.subcommand ?? command.args[0];
    const result = await ownerManager.claimSubowner(code ?? '', message.senderWid, message.context === 'private');
    if (!result.ok) {
      return { handled: true, text: result.reason ?? 'Claim failed.' };
    }

    await transport.sendText(message.chatId, 'Subowner claim accepted.');
    if (result.ownerWid && result.ownerWid !== message.chatId) {
      const requesterLabel = await userLabels.label({
        wid: message.senderWid,
        displayName: message.senderDisplayName,
        transport
      });
      await transport.sendText(result.ownerWid, `A new subowner has claimed access: ${requesterLabel}`);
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

export function buildOwnerDecisionPollQuestion(input: {
  requesterLabel: string;
  requesterWid: string;
  sessionId: string;
}): string {
  return [
    'New subowner approval request',
    `Requester: ${input.requesterLabel}`,
    `WID: ${input.requesterWid}`,
    `Session: ${input.sessionId}`,
    'Fallback if poll choice is not detected: reply /om accept, /om refuse, or /om block using the session above.'
  ].join('\n');
}

import { PollSelectionRule } from '@prisma/client';
import type { CommandRouter } from '../../router/commandRouter';
import { enqueueJob, type BotJobQueue } from '../../jobs/queue';
import type { NormalizedMessage, TransportAdapter } from '../../wa/transportTypes';
import type { DecisionPollManager } from '../decisionPolls/decisionPollManager';
import type { DecisionPollLockHandler } from '../decisionPolls/decisionPollLockDispatcher';
import { isOtpCode } from './otp';
import { OWNER_ONBOARDING_DECISION_PURPOSE, type OwnerManager } from './ownerManager';

const OWNER_DECISION_RECONCILE_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 240_000];

export function registerOwnerCommands(
  router: CommandRouter,
  ownerManager: OwnerManager,
  decisionPolls: DecisionPollManager,
  onDecisionPollLock: DecisionPollLockHandler,
  queue?: BotJobQueue | undefined
): void {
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
      description: 'Ask the owner to approve a new subowner OTP session.',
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
        text: `An owner authentication session is already active. Session: ${result.session.sessionId}\nExpires at ${result.session.expiresAt.toISOString()}.`
      };
    }
    if (result.status === 'cooldown') {
      return {
        handled: true,
        text: `Please wait before requesting another owner authentication session. Try again after ${result.retryAfter.toISOString()}.`
      };
    }

    const { session } = result;
    const ownerRecipients = await ownerManager.listOwnerDecisionRecipientWids();
    const requesterLabel = await formatOwnerOnboardingRequester(message, transport);
    const pollQuestion = buildOwnerDecisionPollQuestion({
      requesterLabel,
      requesterWid: message.senderWid,
      sessionId: session.sessionId
    });
    const prompt = await decisionPolls.prompt({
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
    if (prompt.messageIds.length > 0) {
      await scheduleOwnerDecisionReconciliation(queue, prompt.decisionPollId, session.expiresAt);
    }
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
      description: 'Approve a pending subowner OTP session.'
    }
  }, async ({ message, command, transport }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: 'Usage: /om accept sessionId' };
    }
    const result = await decisionPolls.lockBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      optionIds: ['approve'],
      transport,
      source: 'command'
    });
    if (!result.handled) {
      return { handled: true, text: 'No active session matched that ID.' };
    }
    if (!result.locked) {
      return { handled: true, text: 'That owner authentication session is no longer awaiting a decision.' };
    }
    await onDecisionPollLock(result.lock, transport);
    return { handled: true, text: 'Approved. OTP sent to requester.' };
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
      description: 'Refuse a pending subowner OTP session.'
    }
  }, async ({ message, command, transport }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: 'Usage: /om refuse sessionId' };
    }
    const result = await decisionPolls.lockBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      optionIds: ['refuse'],
      transport,
      source: 'command'
    });
    if (!result.handled) {
      return { handled: true, text: 'No active session matched that ID.' };
    }
    if (!result.locked) {
      return { handled: true, text: 'That owner authentication session is no longer awaiting a decision.' };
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
      description: 'Block a pending subowner OTP requester.'
    }
  }, async ({ message, command, transport }) => {
    const sessionId = command.args[0];
    if (!sessionId) {
      return { handled: true, text: 'Usage: /om block sessionId' };
    }
    const result = await decisionPolls.lockBySubject({
      purpose: OWNER_ONBOARDING_DECISION_PURPOSE,
      subjectId: sessionId,
      voterWid: message.senderWid,
      optionIds: ['block'],
      transport,
      source: 'command'
    });
    if (!result.handled) {
      return { handled: true, text: 'No active session matched that ID.' };
    }
    if (!result.locked) {
      return { handled: true, text: 'That owner authentication session is no longer awaiting a decision.' };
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
  }, async ({ message, command }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: 'Usage: /om unblock @user' };
    }
    const unblocked = await ownerManager.unblockNewOwnerRequester(message.senderWid, targetWid);
    return { handled: true, text: unblocked ? `Unblocked ${targetWid}.` : 'Target is not blocked for owner onboarding.' };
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
      description: 'List active subowners and owner-auth sessions.'
    }
  }, async () => {
    const rows = await ownerManager.listOwnerState();
    return { handled: true, text: rows.length ? rows.join('\n') : 'No active subowners or owner authentication sessions.' };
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
  }, async ({ message, command }) => {
    const targetWid = command.mentions[0] ?? command.args[0];
    if (!targetWid) {
      return { handled: true, text: 'Usage: /om revoke @user' };
    }
    const revoked = await ownerManager.revokeSubownerByOwner(message.senderWid, targetWid);
    return { handled: true, text: revoked ? `Revoked ${targetWid}.` : 'Target is not an active subowner.' };
  });

  router.register('claim', '*', {
    plane: 'system',
    interaction: 'private_same_chat',
    auditAction: 'subowner.claim.attempt'
  }, async ({ message, command, transport }) => {
    const code = command.subcommand ?? command.args[0];
    const result = await ownerManager.claimSubowner(code ?? '', message.senderWid, message.context === 'private');
    if (!result.ok) {
      return { handled: true, text: result.reason ?? 'Claim failed.' };
    }

    await transport.sendText(message.chatId, 'Subowner claim accepted.');
    if (result.ownerWid && result.ownerWid !== message.chatId) {
      await transport.sendText(result.ownerWid, `A new subowner has claimed access: ${message.senderWid}`);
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

export async function formatOwnerOnboardingRequester(
  message: NormalizedMessage,
  transport: Pick<TransportAdapter, 'getKnownContacts'>
): Promise<string> {
  const phoneNumber = phoneNumberFromWid(message.senderWid);
  const contact = (await transport.getKnownContacts()).find((row) => row.wid === message.senderWid);
  const displayName = cleanDisplayName(contact?.displayName) ?? cleanDisplayName(notifyNameFromRawMessage(message.raw));
  if (!displayName) {
    return phoneNumber ?? message.senderWid;
  }
  return `"${displayName}"(${phoneNumber ?? message.senderWid})`;
}

export function buildOwnerDecisionPollQuestion(input: {
  requesterLabel: string;
  requesterWid: string;
  sessionId: string;
}): string {
  return [
    'New subowner authentication session',
    `Requester: ${input.requesterLabel}`,
    `WID: ${input.requesterWid}`,
    `Session: ${input.sessionId}`,
    'Fallback if poll choice is not detected: reply /om accept, /om refuse, or /om block using the session above.'
  ].join('\n');
}

function phoneNumberFromWid(wid: string): string | null {
  const user = wid.split('@')[0];
  return user && /^\d+$/.test(user) ? `+${user}` : null;
}

function cleanDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.replace(/"/g, "'");
}

function notifyNameFromRawMessage(raw: unknown): string | undefined {
  const rawMessage = raw as {
    notifyName?: string;
    _data?: {
      notifyName?: string;
      pushName?: string;
      verifiedName?: string;
    };
  } | null | undefined;
  return rawMessage?._data?.notifyName ?? rawMessage?.notifyName ?? rawMessage?._data?.pushName ?? rawMessage?._data?.verifiedName;
}

async function scheduleOwnerDecisionReconciliation(
  queue: BotJobQueue | undefined,
  decisionPollId: string,
  expiresAt: Date
): Promise<void> {
  if (!queue) {
    return;
  }
  const now = Date.now();
  for (const [index, delay] of OWNER_DECISION_RECONCILE_DELAYS_MS.entries()) {
    if (now + delay >= expiresAt.getTime()) {
      continue;
    }
    await enqueueJob(
      queue,
      'decisionPoll.reconcile',
      { decisionPollId },
      {
        delay,
        jobId: `decisionPoll.reconcile:${decisionPollId}:${index}`
      }
    );
  }
}

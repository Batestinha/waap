import { KnownAccessSourceKind, OtpPurpose, OwnerOtpSessionStatus, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../config';
import { prisma } from '../../db/prisma';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { generateOtpCode, hashOtpCode, isOtpCode, otpHashMatches } from './otp';
import { IdentityRepository } from './identityRepository';
import { IdentityAccessService } from '../../authz/accessPlanes';
import type { PollVoteUpdate, TransportAdapter } from '../../wa/transportTypes';

const SESSION_MINUTES = 5;
const SESSION_MAX_ATTEMPTS = 3;
const NEW_OWNER_REQUEST_COOLDOWN_MINUTES = 15;

export interface OwnerAuthSessionRequest {
  sessionId: string;
  requesterWid: string;
  expiresAt: Date;
}

export interface OwnerAcceptedSession extends OwnerAuthSessionRequest {
  code: string;
}

export type NewOwnerSessionRequestResult =
  | { status: 'created'; session: OwnerAuthSessionRequest }
  | { status: 'blocked'; blockedAt: Date }
  | { status: 'duplicate'; session: OwnerAuthSessionRequest }
  | { status: 'cooldown'; retryAfter: Date };

type OwnerDecision = 'approve' | 'refuse' | 'block';

export interface ClaimSubownerResult {
  ok: boolean;
  reason?: string;
  ownerWid?: string;
  claimantIdentityId?: string;
}

export class OwnerManager {
  private readonly identities: IdentityRepository;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly config: AppConfig,
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
    this.access = new IdentityAccessService(db);
  }

  async handleBotReady(botWid: string): Promise<void> {
    if (!botWid) {
      throw new Error('Cannot bootstrap owner without a current bot WhatsApp ID');
    }

    const isMockRuntime = !this.config.ENABLE_WHATSAPP_RUNTIME;
    await this.identities.ensureIdentity(botWid);
    await this.access.rememberBotAdmin({ wid: botWid, sourceKind: KnownAccessSourceKind.OWNER });
    const now = new Date();
    const existing = await this.db.botInstance.findUnique({ where: { id: this.config.BOT_INSTANCE_ID } });

    if (!existing) {
      const boundWid = isMockRuntime ? null : botWid;
      await this.db.botInstance.create({
        data: {
          id: this.config.BOT_INSTANCE_ID,
          boundWid,
          firstSeenAt: boundWid ? now : null,
          lastReadyAt: now
        }
      });
      if (boundWid) {
        await this.audit.record({
          action: 'owner.bound',
          targetJson: { botWid },
          metadataJson: { botInstanceId: this.config.BOT_INSTANCE_ID }
        });
      }
      return;
    }

    if (isMockRuntime) {
      await this.db.botInstance.update({
        where: { id: existing.id },
        data: { lastReadyAt: now }
      });
      return;
    }

    if (existing.boundWid && existing.boundWid !== botWid) {
      const previousWid = existing.boundWid;
      const canReplaceMockBinding = isMockWid(previousWid);
      const canRebind =
        canReplaceMockBinding ||
        (this.config.NODE_ENV === 'development' && this.config.ALLOW_WA_REBIND_IN_DEV);
      if (!canRebind) {
        throw new Error(
          `Bot instance is bound to ${previousWid}, but current WhatsApp session is ${botWid}. Refusing to start.`
        );
      }
      await this.db.botInstance.update({
        where: { id: existing.id },
        data: { boundWid: botWid, lastReadyAt: now }
      });
      await this.audit.record({
        action: canReplaceMockBinding ? 'owner.rebound.from_mock' : 'owner.rebound.development',
        targetJson: { previousWid, botWid },
        metadataJson: { botInstanceId: this.config.BOT_INSTANCE_ID }
      });
      return;
    }

    const wasUnbound = !existing.boundWid;
    await this.db.botInstance.update({
      where: { id: existing.id },
      data: {
        boundWid: existing.boundWid ?? botWid,
        firstSeenAt: existing.firstSeenAt ?? now,
        lastReadyAt: now
      }
    });
    if (wasUnbound) {
      await this.audit.record({
        action: 'owner.bound',
        targetJson: { botWid },
        metadataJson: { botInstanceId: this.config.BOT_INSTANCE_ID }
      });
    }
  }

  async getOwnerWid(): Promise<string | null> {
    const instance = await this.db.botInstance.findUnique({ where: { id: this.config.BOT_INSTANCE_ID } });
    return instance?.boundWid ?? null;
  }

  async assertBoundOwner(wid: string): Promise<void> {
    const ownerWid = await this.getOwnerWid();
    if (!ownerWid || ownerWid !== wid) {
      throw new Error('Only the bound owner account can run this owner-manager command.');
    }
  }

  async assertOwnerActor(wid: string): Promise<void> {
    const ownerWid = await this.getOwnerWid();
    if (ownerWid === wid) {
      return;
    }

    const identity = await this.db.waIdentity.findUnique({
      where: { wid },
      include: { subowner: true }
    });
    if (identity?.subowner?.status === 'ACTIVE') {
      return;
    }

    throw new Error('Only the bound owner account or active subowners can run this owner-manager command.');
  }

  async listOwnerDecisionRecipientWids(): Promise<string[]> {
    const ownerWid = await this.getOwnerWid();
    const subowners = await this.db.subowner.findMany({
      where: { status: 'ACTIVE' },
      include: { identity: true },
      orderBy: { createdAt: 'asc' }
    });
    return uniqueWids([
      ...(ownerWid ? [ownerWid] : []),
      ...subowners.map((subowner) => subowner.identity.wid)
    ]);
  }

  async requestNewOwnerSession(requesterWid: string): Promise<NewOwnerSessionRequestResult> {
    const requester = await this.identities.ensureIdentity(requesterWid);
    const now = new Date();

    const block = await this.db.ownerOnboardingBlock.findFirst({
      where: {
        identityId: requester.id,
        active: true
      }
    });
    if (block) {
      return { status: 'blocked', blockedAt: block.createdAt };
    }

    const existingSession = await this.db.ownerOtpSession.findFirst({
      where: {
        requesterIdentityId: requester.id,
        purpose: OtpPurpose.NEW_SUBOWNER,
        status: { in: [OwnerOtpSessionStatus.ACTIVE, OwnerOtpSessionStatus.ACCEPTED] },
        expiresAt: { gt: now }
      },
      orderBy: { createdAt: 'desc' }
    });
    if (existingSession) {
      return {
        status: 'duplicate',
        session: {
          sessionId: existingSession.id,
          requesterWid,
          expiresAt: existingSession.expiresAt
        }
      };
    }

    const lastSession = await this.db.ownerOtpSession.findFirst({
      where: {
        requesterIdentityId: requester.id,
        purpose: OtpPurpose.NEW_SUBOWNER
      },
      orderBy: { createdAt: 'desc' }
    });
    const retryAfter = lastSession ? addMinutes(lastSession.createdAt, NEW_OWNER_REQUEST_COOLDOWN_MINUTES) : null;
    if (retryAfter && retryAfter > now) {
      return { status: 'cooldown', retryAfter };
    }

    const expiresAt = addMinutes(now, SESSION_MINUTES);
    const session = await this.db.ownerOtpSession.create({
      data: {
        requesterIdentityId: requester.id,
        purpose: OtpPurpose.NEW_SUBOWNER,
        expiresAt,
        maxAttempts: SESSION_MAX_ATTEMPTS
      }
    });
    await this.audit.record({
      actorIdentityId: requester.id,
      action: 'owner.new_owner_session.requested',
      targetJson: { sessionId: session.id, requesterWid },
      metadataJson: { expiresAt, maxAttempts: SESSION_MAX_ATTEMPTS }
    });
    return {
      status: 'created',
      session: { sessionId: session.id, requesterWid, expiresAt }
    };
  }

  async attachDecisionPoll(sessionId: string, recipientWid: string, pollMessageId?: string): Promise<void> {
    if (!pollMessageId) {
      return;
    }
    await this.db.ownerOtpDecisionPoll.create({
      data: {
        sessionId,
        recipientWid,
        pollWaMsgId: pollMessageId
      }
    });
    await this.db.ownerOtpSession.update({
      where: { id: sessionId },
      data: { decisionPollWaMsgId: pollMessageId }
    });
  }

  async acceptNewOwnerSession(ownerWid: string, sessionId: string): Promise<OwnerAcceptedSession | null> {
    await this.assertOwnerActor(ownerWid);
    const session = await this.activeRequestedSession(sessionId);
    if (!session) {
      return null;
    }
    const code = generateOtpCode();
    const locked = await this.db.ownerOtpSession.updateMany({
      where: { id: session.id, status: OwnerOtpSessionStatus.ACTIVE },
      data: {
        status: OwnerOtpSessionStatus.ACCEPTED,
        otpHash: hashOtpCode(code, this.config.SECRET_ENCRYPTION_KEY),
        acceptedAt: new Date()
      }
    });
    if (locked.count !== 1) {
      return null;
    }
    await this.audit.record({
      actorIdentityId: (await this.identities.ensureIdentity(ownerWid)).id,
      action: 'owner.new_owner_session.accepted',
      targetJson: { sessionId, requesterWid: session.requester.wid }
    });
    return { sessionId, requesterWid: session.requester.wid, expiresAt: session.expiresAt, code };
  }

  async refuseNewOwnerSession(ownerWid: string, sessionId: string): Promise<string | null> {
    await this.assertOwnerActor(ownerWid);
    const session = await this.activeRequestedSession(sessionId);
    if (!session) {
      return null;
    }
    const locked = await this.db.ownerOtpSession.updateMany({
      where: { id: session.id, status: OwnerOtpSessionStatus.ACTIVE },
      data: { status: OwnerOtpSessionStatus.REFUSED, completedAt: new Date() }
    });
    if (locked.count !== 1) {
      return null;
    }
    return session.requester.wid;
  }

  async blockNewOwnerSession(ownerWid: string, sessionId: string): Promise<string | null> {
    await this.assertOwnerActor(ownerWid);
    const session = await this.activeRequestedSession(sessionId);
    if (!session) {
      return null;
    }
    const owner = await this.identities.ensureIdentity(ownerWid);
    let locked = false;
    await this.db.$transaction(async (tx) => {
      const updated = await tx.ownerOtpSession.updateMany({
        where: { id: session.id, status: OwnerOtpSessionStatus.ACTIVE },
        data: { status: OwnerOtpSessionStatus.BLOCKED, completedAt: new Date() }
      });
      if (updated.count !== 1) {
        return;
      }
      locked = true;
      await tx.ownerOnboardingBlock.upsert({
        where: { identityId: session.requesterIdentityId },
        create: {
          identityId: session.requesterIdentityId,
          blockedByIdentityId: owner.id,
          sessionId: session.id
        },
        update: {
          active: true,
          blockedByIdentityId: owner.id,
          sessionId: session.id,
          reason: null
        }
      });
    });
    if (!locked) {
      return null;
    }
    await this.audit.record({
      actorIdentityId: owner.id,
      action: 'owner.new_owner_requester.blocked',
      targetJson: { requesterWid: session.requester.wid, sessionId: session.id }
    });
    return session.requester.wid;
  }

  async handleDecisionPollVote(vote: PollVoteUpdate, transport: TransportAdapter): Promise<boolean> {
    const decisionPoll = await this.db.ownerOtpDecisionPoll.findUnique({
      where: { pollWaMsgId: vote.pollWaMsgId },
      include: {
        session: {
          include: { requester: true }
        }
      }
    });
    const session =
      decisionPoll?.session ??
      (await this.db.ownerOtpSession.findFirst({
        where: {
          decisionPollWaMsgId: vote.pollWaMsgId
        },
        include: { requester: true }
      }));
    if (!session) {
      return false;
    }
    if (session.status !== OwnerOtpSessionStatus.ACTIVE) {
      return true;
    }

    if (!(await this.isOwnerActor(vote.voterWid))) {
      return true;
    }

    const selected = resolveOwnerDecision(vote);
    if (selected === 'approve') {
      const accepted = await this.acceptNewOwnerSession(vote.voterWid, session.id);
      if (accepted) {
        await this.sendDecisionLockNotice({
          sessionId: session.id,
          requesterWid: accepted.requesterWid,
          voterWid: vote.voterWid,
          decision: 'approve',
          transport
        });
        await transport.sendText(accepted.requesterWid, `OTP: ${accepted.code}\nExpires at ${accepted.expiresAt.toISOString()}.`);
      }
      return true;
    }
    if (selected === 'refuse') {
      const requesterWid = await this.refuseNewOwnerSession(vote.voterWid, session.id);
      if (requesterWid) {
        await this.sendDecisionLockNotice({
          sessionId: session.id,
          requesterWid,
          voterWid: vote.voterWid,
          decision: 'refuse',
          transport
        });
        await transport.sendText(requesterWid, 'New owner request refused.');
      }
      return true;
    }
    if (selected === 'block') {
      const requesterWid = await this.blockNewOwnerSession(vote.voterWid, session.id);
      if (requesterWid) {
        await this.sendDecisionLockNotice({
          sessionId: session.id,
          requesterWid,
          voterWid: vote.voterWid,
          decision: 'block',
          transport
        });
        await transport.sendText(requesterWid, 'New owner request blocked.');
      }
      return true;
    }
    return true;
  }

  async hasAcceptedNewOwnerSession(requesterWid: string): Promise<boolean> {
    const requester = await this.db.waIdentity.findUnique({ where: { wid: requesterWid } });
    if (!requester) {
      return false;
    }
    return Boolean(
      await this.db.ownerOtpSession.findFirst({
        where: {
          requesterIdentityId: requester.id,
          status: OwnerOtpSessionStatus.ACCEPTED,
          expiresAt: { gt: new Date() }
        }
      })
    );
  }

  async claimSubowner(codeInput: string, claimantWid: string, isPrivateChat: boolean): Promise<ClaimSubownerResult> {
    const code = codeInput.trim();
    if (!isPrivateChat) {
      return { ok: false, reason: 'Subowner claims must happen in a private chat.' };
    }
    if (!isOtpCode(code)) {
      return { ok: false, reason: 'Claim code must be a 9-digit OTP.' };
    }

    const claimant = await this.identities.ensureIdentity(claimantWid);
    const session = await this.db.ownerOtpSession.findFirst({
      where: {
        requesterIdentityId: claimant.id,
        status: OwnerOtpSessionStatus.ACCEPTED,
        expiresAt: { gt: new Date() },
        otpHash: { not: null }
      },
      orderBy: { createdAt: 'desc' }
    });
    if (!session?.otpHash) {
      return { ok: false, reason: 'No accepted owner authentication session is active.' };
    }

    if (session.attempts >= session.maxAttempts) {
      await this.db.ownerOtpSession.update({
        where: { id: session.id },
        data: { status: OwnerOtpSessionStatus.FAILED }
      });
      return { ok: false, reason: 'That authentication session has exceeded its attempt limit.' };
    }

    if (!otpHashMatches(session.otpHash, hashOtpCode(code, this.config.SECRET_ENCRYPTION_KEY))) {
      const attempts = session.attempts + 1;
      await this.db.ownerOtpSession.update({
        where: { id: session.id },
        data: {
          attempts: { increment: 1 },
          status: attempts >= session.maxAttempts ? OwnerOtpSessionStatus.FAILED : OwnerOtpSessionStatus.ACCEPTED
        }
      });
      return {
        ok: false,
        reason:
          attempts >= session.maxAttempts
            ? 'Authentication failed; attempt limit reached.'
            : `Incorrect OTP. ${session.maxAttempts - attempts} attempt(s) remaining.`
      };
    }

    const ownerWid = await this.getOwnerWid();
    const ownerIdentity = ownerWid ? await this.identities.ensureIdentity(ownerWid) : null;
    await this.db.$transaction(async (tx) => {
      await tx.ownerOtpSession.update({
        where: { id: session.id },
        data: {
          attempts: { increment: 1 },
          status: OwnerOtpSessionStatus.COMPLETED,
          completedAt: new Date()
        }
      });
      await tx.subowner.upsert({
        where: { identityId: claimant.id },
        create: {
          identityId: claimant.id,
          grantedByIdentityId: ownerIdentity?.id ?? null,
          status: 'ACTIVE'
        },
        update: {
          grantedByIdentityId: ownerIdentity?.id ?? null,
          status: 'ACTIVE',
          revokedAt: null
        }
      });
      await tx.auditLog.create({
        data: {
          actorIdentityId: claimant.id,
          action: 'subowner.claimed',
          targetJson: { sessionId: session.id }
        }
      });
    });

    await this.access.rememberBotAdmin({
      wid: claimantWid,
      sourceKind: KnownAccessSourceKind.SUBOWNER,
      sourceId: session.id
    });

    return {
      ok: true,
      claimantIdentityId: claimant.id,
      ...(ownerWid ? { ownerWid } : {})
    };
  }

  async unblockNewOwnerRequester(ownerWid: string, requesterWid: string): Promise<boolean> {
    await this.assertOwnerActor(ownerWid);
    const requester = await this.db.waIdentity.findUnique({ where: { wid: requesterWid } });
    if (!requester) {
      return false;
    }
    const block = await this.db.ownerOnboardingBlock.findFirst({
      where: {
        identityId: requester.id,
        active: true
      }
    });
    if (!block) {
      return false;
    }

    await this.db.ownerOnboardingBlock.update({
      where: { identityId: requester.id },
      data: { active: false }
    });
    const owner = await this.identities.ensureIdentity(ownerWid);
    await this.audit.record({
      actorIdentityId: owner.id,
      action: 'owner.new_owner_requester.unblocked',
      targetJson: { requesterWid }
    });
    return true;
  }

  async listOwnerState(): Promise<string[]> {
    const [subowners, sessions, blocks] = await Promise.all([
      this.db.subowner.findMany({
        where: { status: 'ACTIVE' },
        include: { identity: true },
        orderBy: { createdAt: 'asc' }
      }),
      this.db.ownerOtpSession.findMany({
        where: { status: { in: [OwnerOtpSessionStatus.ACTIVE, OwnerOtpSessionStatus.ACCEPTED] } },
        include: { requester: true },
        orderBy: { createdAt: 'desc' },
        take: 20
      }),
      this.db.ownerOnboardingBlock.findMany({
        where: { active: true },
        include: { identity: true },
        orderBy: { createdAt: 'desc' },
        take: 20
      })
    ]);
    return [
      ...subowners.map((row) => `subowner ${row.identity.wid} since ${row.createdAt.toISOString()}`),
      ...sessions.map((row) => `session ${row.id} ${row.status} requester=${row.requester.wid} expires=${row.expiresAt.toISOString()}`),
      ...blocks.map((row) => `blocked ${row.identity.wid} since ${row.createdAt.toISOString()}`)
    ];
  }

  async revokeSubownerByOwner(ownerWid: string, targetWid: string): Promise<boolean> {
    await this.assertBoundOwner(ownerWid);
    const target = await this.db.waIdentity.findUnique({ where: { wid: targetWid }, include: { subowner: true } });
    if (!target?.subowner || target.subowner.status !== 'ACTIVE') {
      return false;
    }
    await this.db.subowner.update({
      where: { identityId: target.id },
      data: { status: 'REVOKED', revokedAt: new Date() }
    });
    await this.access.deactivateBotAdmin({ wid: targetWid, sourceKind: KnownAccessSourceKind.SUBOWNER });
    await this.audit.record({
      action: 'owner.subowner.revoked',
      targetJson: { targetWid }
    });
    return true;
  }

  private async isOwnerActor(wid: string): Promise<boolean> {
    try {
      await this.assertOwnerActor(wid);
      return true;
    } catch {
      return false;
    }
  }

  private async sendDecisionLockNotice(input: {
    sessionId: string;
    requesterWid: string;
    voterWid: string;
    decision: OwnerDecision;
    transport: TransportAdapter;
  }): Promise<void> {
    const polls = await this.db.ownerOtpDecisionPoll.findMany({
      where: { sessionId: input.sessionId },
      orderBy: { createdAt: 'asc' }
    });
    const pollByRecipient = new Map(polls.map((poll) => [poll.recipientWid, poll.pollWaMsgId]));
    const recipients = uniqueWids([...polls.map((poll) => poll.recipientWid), ...(await this.listOwnerDecisionRecipientWids())]);
    const text = `Owner onboarding decision locked: ${input.decision} for ${input.requesterWid} by ${input.voterWid}.`;

    for (const recipientWid of recipients) {
      const quotedMessageId = pollByRecipient.get(recipientWid);
      await input.transport.sendText(
        recipientWid,
        text,
        quotedMessageId ? { quotedMessageId } : undefined
      );
    }
  }

  private async activeRequestedSession(sessionId: string) {
    const session = await this.db.ownerOtpSession.findUnique({
      where: { id: sessionId },
      include: { requester: true }
    });
    if (!session || session.status !== OwnerOtpSessionStatus.ACTIVE) {
      return null;
    }
    if (session.expiresAt < new Date()) {
      await this.db.ownerOtpSession.update({
        where: { id: session.id },
        data: { status: OwnerOtpSessionStatus.EXPIRED }
      });
      return null;
    }
    return session;
  }
}

function stripPollOptionNumber(name: string): string {
  return name.trim().replace(/^\d+[).:-]\s+/, '');
}

function resolveOwnerDecision(vote: PollVoteUpdate): OwnerDecision | null {
  const selected = stripPollOptionNumber(vote.selectedOptionNames[0] ?? '').toLowerCase();
  if (selected === 'approve' || selected === 'accept') {
    return 'approve';
  }
  if (selected === 'refuse') {
    return 'refuse';
  }
  if (selected === 'block') {
    return 'block';
  }

  switch (vote.selectedOptionNumbers[0]) {
    case 1:
      return 'approve';
    case 2:
      return 'refuse';
    case 3:
      return 'block';
    default:
      return null;
  }
}

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

function uniqueWids(wids: string[]): string[] {
  return [...new Set(wids.filter(Boolean))];
}

function isMockWid(wid: string): boolean {
  return wid === 'bot@mock' || wid.endsWith('@mock');
}

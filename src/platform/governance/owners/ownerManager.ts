import { KnownAccessSourceKind, OtpPurpose, OwnerOtpSessionStatus, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../config/runtimeConfig';
import { prisma } from '../../db/prisma';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { IdentityRepository } from './identityRepository';
import { IdentityAccessService } from '../authz/accessPlanes';
import type { TransportAdapter } from '../../transport/transportTypes';
import { formatUserLabel } from '../../identity/userLabel';
import { actorIdentityWids, type ActorIdentityRef } from '../../identity/messageActor';
import { IdentityResolver } from '../../identity/identityResolver';
import { I18nService } from '../../i18n';
import { ensureBotAccount, ensureBotBinding, ensureBotProfile } from '../../tenancy/botProfileTenant';

const SESSION_MINUTES = 5;
const NEW_OWNER_REQUEST_COOLDOWN_MINUTES = 15;

export interface OwnerAuthSessionRequest {
  sessionId: string;
  requesterWid: string;
  expiresAt: Date;
}

export type OwnerAcceptedSession = OwnerAuthSessionRequest;

export type NewOwnerSessionRequestResult =
  | { status: 'created'; session: OwnerAuthSessionRequest }
  | { status: 'blocked'; blockedAt: Date }
  | { status: 'duplicate'; session: OwnerAuthSessionRequest }
  | { status: 'cooldown'; retryAfter: Date };

type OwnerDecision = 'approve' | 'refuse' | 'block';

interface OwnerOnboardingPromptLock {
  flowPromptId?: string | undefined;
  purpose: string;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  voterWid: string;
  selectedOptions: Array<{ id: string; label: string; number?: number | undefined }>;
  selectionRule?: unknown;
}

export const OWNER_ONBOARDING_DECISION_PURPOSE = 'owner.onboarding';

export class OwnerManager {
  private readonly identities: IdentityRepository;
  private readonly identityResolver: IdentityResolver;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly config: AppConfig,
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly i18n: I18nService = new I18nService()
  ) {
    this.identities = new IdentityRepository(db);
    this.identityResolver = new IdentityResolver(db);
    this.access = new IdentityAccessService(db, config.BOT_PROFILE_ID, config.BOT_BINDING_ID);
  }

  async handleBotReady(botWid: string): Promise<void> {
    if (!botWid) {
      throw new Error('Cannot bootstrap owner without a current bot WhatsApp ID');
    }

    const isMockRuntime = !this.config.ENABLE_WHATSAPP_RUNTIME;
    if (!isMockRuntime) {
      await this.assertBotWidAvailable(botWid);
    }
    await this.identities.ensureIdentity(botWid);
    await this.access.rememberBotAdmin({ wid: botWid, sourceKind: KnownAccessSourceKind.OWNER });
    const now = new Date();
    await ensureBotBinding(this.db, this.config.BOT_BINDING_ID, this.config.BOT_ACCOUNT_ID, this.config.BOT_PROFILE_ID);
    const existing = await this.db.botAccount.findUnique({ where: { id: this.config.BOT_ACCOUNT_ID } });

    if (isMockRuntime) {
      await Promise.all([
        this.db.botAccount.update({
          where: { id: this.config.BOT_ACCOUNT_ID },
          data: { lastReadyAt: now }
        }),
        this.db.botProfile.update({
          where: { id: this.config.BOT_PROFILE_ID },
          data: { lastReadyAt: now }
        }),
        this.db.botAccountProfileBinding.update({
          where: { id: this.config.BOT_BINDING_ID },
          data: { lastReadyAt: now }
        })
      ]);
      return;
    }

    if (!existing) {
      await ensureBotAccount(this.db, this.config.BOT_ACCOUNT_ID);
    }

    const account = existing ?? await this.db.botAccount.findUniqueOrThrow({ where: { id: this.config.BOT_ACCOUNT_ID } });

    if (account.boundWid && account.boundWid !== botWid) {
      const previousWid = account.boundWid;
      const canReplaceMockBinding = isMockWid(previousWid);
      const canRebind =
        canReplaceMockBinding ||
        (this.config.NODE_ENV === 'development' && this.config.ALLOW_WA_REBIND_IN_DEV);
      if (!canRebind) {
        throw new Error(
          `Bot account is bound to ${previousWid}, but current WhatsApp session is ${botWid}. Refusing to start.`
        );
      }
      await this.db.botAccount.update({
        where: { id: this.config.BOT_ACCOUNT_ID },
        data: { boundWid: botWid, lastReadyAt: now }
      });
      await this.db.botProfile.update({
        where: { id: this.config.BOT_PROFILE_ID },
        data: { lastReadyAt: now }
      });
      await this.audit.record({
        action: canReplaceMockBinding ? 'owner.rebound.from_mock' : 'owner.rebound.development',
        targetJson: { previousWid, botWid },
        metadataJson: { botAccountId: this.config.BOT_ACCOUNT_ID, botProfileId: this.config.BOT_PROFILE_ID }
      });
      return;
    }

    const wasUnbound = !account.boundWid;
    await Promise.all([
      this.db.botAccount.update({
        where: { id: this.config.BOT_ACCOUNT_ID },
        data: {
          boundWid: account.boundWid ?? botWid,
          firstSeenAt: account.firstSeenAt ?? now,
          lastReadyAt: now
        }
      }),
      this.db.botProfile.update({
        where: { id: this.config.BOT_PROFILE_ID },
        data: {
          firstSeenAt: account.firstSeenAt ?? now,
          lastReadyAt: now
        }
      })
    ]);
    if (wasUnbound) {
      await this.audit.record({
        action: 'owner.bound',
        targetJson: { botWid },
        metadataJson: { botAccountId: this.config.BOT_ACCOUNT_ID, botProfileId: this.config.BOT_PROFILE_ID }
      });
    }
  }

  async getOwnerWid(): Promise<string | null> {
    const account = await this.db.botAccount.findUnique({ where: { id: this.config.BOT_ACCOUNT_ID } });
    return account?.boundWid ?? null;
  }

  private async assertBotWidAvailable(botWid: string): Promise<void> {
    const duplicate = await this.db.botAccount.findFirst({
      where: {
        boundWid: botWid,
        id: { not: this.config.BOT_ACCOUNT_ID }
      },
      select: { id: true }
    });
    if (duplicate) {
      throw new Error(`WhatsApp account ${botWid} is already bound to bot account ${duplicate.id}.`);
    }
  }

  async clearBotBinding(actorWid?: string): Promise<string | null> {
    const existing = await this.db.botAccount.findUnique({ where: { id: this.config.BOT_ACCOUNT_ID } });
    if (!existing?.boundWid) {
      return null;
    }
    const previousWid = existing.boundWid;
    await this.db.botAccount.update({
      where: { id: existing.id },
      data: { boundWid: null }
    });
    await this.audit.record({
      action: 'owner.unbound',
      targetJson: { previousWid },
      metadataJson: {
        botAccountId: this.config.BOT_ACCOUNT_ID,
        botProfileId: this.config.BOT_PROFILE_ID,
        ...(actorWid ? { actorWid } : {})
      }
    });
    return previousWid;
  }

  async assertBoundOwner(actor: ActorIdentityRef): Promise<void> {
    const ownerWid = await this.getOwnerWid();
    if (!ownerWid || !(await this.identityResolver.matches(actor, ownerWid))) {
      throw new Error('Only the bound owner account can run this owner-manager command.');
    }
  }

  async assertOwnerActor(actor: ActorIdentityRef): Promise<string> {
    const wids = actorIdentityWids(actor);
    const ownerWid = await this.getOwnerWid();
    if (ownerWid && await this.identityResolver.matches(actor, ownerWid)) {
      return ownerWid;
    }

    for (const wid of wids) {
      const identityBase = await this.identities.findByWid(wid);
      const identity = identityBase
        ? await this.db.waIdentity.findUnique({
            where: { id: identityBase.id },
            select: { id: true }
          })
        : null;
      if (identity && await this.isActiveSubowner(identity.id)) {
        return wid;
      }
    }

    throw new Error('Only the bound owner account or active subowners can run this owner-manager command.');
  }

  async listOwnerDecisionRecipientWids(): Promise<string[]> {
    const ownerWid = await this.getOwnerWid();
    const subowners = await this.db.subowner.findMany({
      where: { botProfileId: this.config.BOT_PROFILE_ID, status: 'ACTIVE' },
      include: { identity: true },
      orderBy: { createdAt: 'asc' }
    });
    return uniqueWids([
      ...(ownerWid ? [ownerWid] : []),
      ...subowners.map((subowner) => subowner.identity.wid)
    ]);
  }

  async requestNewOwnerSession(requesterWid: string): Promise<NewOwnerSessionRequestResult> {
    await ensureBotBinding(this.db, this.config.BOT_BINDING_ID, this.config.BOT_ACCOUNT_ID, this.config.BOT_PROFILE_ID);
    const requester = await this.identities.ensureIdentity(requesterWid);
    const now = new Date();

    const block = await this.db.ownerOnboardingBlock.findFirst({
      where: {
        botProfileId: this.config.BOT_PROFILE_ID,
        identityId: requester.id,
        active: true
      }
    });
    if (block) {
      return { status: 'blocked', blockedAt: block.createdAt };
    }

    const existingSession = await this.db.ownerOtpSession.findFirst({
      where: {
        botProfileId: this.config.BOT_PROFILE_ID,
        requesterIdentityId: requester.id,
        purpose: OtpPurpose.NEW_SUBOWNER,
        status: OwnerOtpSessionStatus.ACTIVE,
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
        botProfileId: this.config.BOT_PROFILE_ID,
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
        botProfileId: this.config.BOT_PROFILE_ID,
        requesterIdentityId: requester.id,
        purpose: OtpPurpose.NEW_SUBOWNER,
        expiresAt
      }
    });
    await this.audit.record({
      actorIdentityId: requester.id,
      action: 'owner.new_owner_session.requested',
      targetJson: { sessionId: session.id, requesterWid },
      metadataJson: { botProfileId: this.config.BOT_PROFILE_ID, expiresAt }
    });
    return {
      status: 'created',
      session: { sessionId: session.id, requesterWid, expiresAt }
    };
  }

  async acceptNewOwnerSession(ownerActor: ActorIdentityRef, sessionId: string): Promise<OwnerAcceptedSession | null> {
    const ownerWid = await this.assertOwnerActor(ownerActor);
    const session = await this.activeRequestedSession(sessionId);
    if (!session) {
      return null;
    }
    const owner = await this.identities.ensureIdentity(ownerWid);
    const now = new Date();
    let granted = false;
    await this.db.$transaction(async (tx) => {
      const locked = await tx.ownerOtpSession.updateMany({
        where: { id: session.id, botProfileId: this.config.BOT_PROFILE_ID, status: OwnerOtpSessionStatus.ACTIVE },
        data: {
          status: OwnerOtpSessionStatus.COMPLETED,
          acceptedAt: now,
          completedAt: now
        }
      });
      if (locked.count !== 1) {
        return;
      }
      granted = true;
      await tx.subowner.upsert({
        where: {
          botProfileId_identityId: {
            botProfileId: this.config.BOT_PROFILE_ID,
            identityId: session.requesterIdentityId
          }
        },
        create: {
          botProfileId: this.config.BOT_PROFILE_ID,
          identityId: session.requesterIdentityId,
          grantedByIdentityId: owner.id,
          status: 'ACTIVE'
        },
        update: {
          grantedByIdentityId: owner.id,
          status: 'ACTIVE',
          revokedAt: null
        }
      });
    });
    if (!granted) {
      return null;
    }
    await this.access.rememberBotAdmin({
      wid: session.requester.wid,
      sourceKind: KnownAccessSourceKind.SUBOWNER,
      sourceId: session.id
    });
    await this.audit.record({
      actorIdentityId: owner.id,
      action: 'owner.new_owner_session.accepted',
      targetJson: { sessionId, requesterWid: session.requester.wid },
      metadataJson: { botProfileId: this.config.BOT_PROFILE_ID, directGrant: true }
    });
    return { sessionId, requesterWid: session.requester.wid, expiresAt: session.expiresAt };
  }

  async refuseNewOwnerSession(ownerActor: ActorIdentityRef, sessionId: string): Promise<string | null> {
    await this.assertOwnerActor(ownerActor);
    const session = await this.activeRequestedSession(sessionId);
    if (!session) {
      return null;
    }
    const locked = await this.db.ownerOtpSession.updateMany({
      where: { id: session.id, botProfileId: this.config.BOT_PROFILE_ID, status: OwnerOtpSessionStatus.ACTIVE },
      data: { status: OwnerOtpSessionStatus.REFUSED, completedAt: new Date() }
    });
    if (locked.count !== 1) {
      return null;
    }
    return session.requester.wid;
  }

  async blockNewOwnerSession(ownerActor: ActorIdentityRef, sessionId: string): Promise<string | null> {
    const ownerWid = await this.assertOwnerActor(ownerActor);
    const session = await this.activeRequestedSession(sessionId);
    if (!session) {
      return null;
    }
    const owner = await this.identities.ensureIdentity(ownerWid);
    let locked = false;
    await this.db.$transaction(async (tx) => {
      const updated = await tx.ownerOtpSession.updateMany({
        where: { id: session.id, botProfileId: this.config.BOT_PROFILE_ID, status: OwnerOtpSessionStatus.ACTIVE },
        data: { status: OwnerOtpSessionStatus.BLOCKED, completedAt: new Date() }
      });
      if (updated.count !== 1) {
        return;
      }
      locked = true;
      await tx.ownerOnboardingBlock.upsert({
        where: {
          botProfileId_identityId: {
            botProfileId: this.config.BOT_PROFILE_ID,
            identityId: session.requesterIdentityId
          }
        },
        create: {
          botProfileId: this.config.BOT_PROFILE_ID,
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
      targetJson: { requesterWid: session.requester.wid, sessionId: session.id },
      metadataJson: { botProfileId: this.config.BOT_PROFILE_ID }
    });
    return session.requester.wid;
  }

  async handleFlowPromptLock(lock: OwnerOnboardingPromptLock, transport: TransportAdapter): Promise<boolean> {
    if (lock.purpose !== OWNER_ONBOARDING_DECISION_PURPOSE || !lock.subjectId) {
      return false;
    }
    const selected = resolveOwnerDecision(lock);
    if (selected === 'approve') {
      const accepted = await this.acceptNewOwnerSession(lock.voterWid, lock.subjectId);
      if (accepted) {
        const t = await this.i18n.translatorForIdentity(accepted.requesterWid);
        await transport.sendText(accepted.requesterWid, t('core.owner.requestApprovedNotification'));
      }
      return true;
    }
    if (selected === 'refuse') {
      const requesterWid = await this.refuseNewOwnerSession(lock.voterWid, lock.subjectId);
      if (requesterWid) {
        const t = await this.i18n.translatorForIdentity(requesterWid);
        await transport.sendText(requesterWid, t('core.owner.requestRefusedNotification'));
      }
      return true;
    }
    if (selected === 'block') {
      const requesterWid = await this.blockNewOwnerSession(lock.voterWid, lock.subjectId);
      if (requesterWid) {
        const t = await this.i18n.translatorForIdentity(requesterWid);
        await transport.sendText(requesterWid, t('core.owner.requestBlockedNotification'));
      }
      return true;
    }
    return true;
  }

  async unblockNewOwnerRequester(ownerActor: ActorIdentityRef, requesterWid: string): Promise<boolean> {
    const ownerWid = await this.assertOwnerActor(ownerActor);
    const requester = await this.identities.findByWid(requesterWid);
    if (!requester) {
      return false;
    }
    const block = await this.db.ownerOnboardingBlock.findFirst({
      where: {
        botProfileId: this.config.BOT_PROFILE_ID,
        identityId: requester.id,
        active: true
      }
    });
    if (!block) {
      return false;
    }

    await this.db.ownerOnboardingBlock.update({
      where: {
        botProfileId_identityId: {
          botProfileId: this.config.BOT_PROFILE_ID,
          identityId: requester.id
        }
      },
      data: { active: false }
    });
    const owner = await this.identities.ensureIdentity(ownerWid);
    await this.audit.record({
      actorIdentityId: owner.id,
      action: 'owner.new_owner_requester.unblocked',
      targetJson: { requesterWid },
      metadataJson: { botProfileId: this.config.BOT_PROFILE_ID }
    });
    return true;
  }

  async listOwnerState(): Promise<string[]> {
    const [subowners, sessions, blocks] = await Promise.all([
      this.db.subowner.findMany({
        where: { botProfileId: this.config.BOT_PROFILE_ID, status: 'ACTIVE' },
        include: { identity: true },
        orderBy: { createdAt: 'asc' }
      }),
      this.db.ownerOtpSession.findMany({
        where: {
          botProfileId: this.config.BOT_PROFILE_ID,
          status: OwnerOtpSessionStatus.ACTIVE
        },
        include: { requester: true },
        orderBy: { createdAt: 'desc' },
        take: 20
      }),
      this.db.ownerOnboardingBlock.findMany({
        where: { botProfileId: this.config.BOT_PROFILE_ID, active: true },
        include: { identity: true },
        orderBy: { createdAt: 'desc' },
        take: 20
      })
    ]);
    return [
      ...subowners.map((row) => `subowner ${formatUserLabel(row.identity.wid, row.identity.displayName)} since ${row.createdAt.toISOString()}`),
      ...sessions.map((row) => `session ${row.id} ${row.status} requester=${formatUserLabel(row.requester.wid, row.requester.displayName)} expires=${row.expiresAt.toISOString()}`),
      ...blocks.map((row) => `blocked ${formatUserLabel(row.identity.wid, row.identity.displayName)} since ${row.createdAt.toISOString()}`)
    ];
  }

  async revokeSubownerByOwner(ownerActor: ActorIdentityRef, targetWid: string): Promise<boolean> {
    await this.assertBoundOwner(ownerActor);
    const targetBase = await this.identities.findByWid(targetWid);
    const targetSubowner = targetBase
      ? await this.db.subowner.findUnique({
          where: {
            botProfileId_identityId: {
              botProfileId: this.config.BOT_PROFILE_ID,
              identityId: targetBase.id
            }
          }
        })
      : null;
    if (!targetBase || targetSubowner?.status !== 'ACTIVE') {
      return false;
    }
    await this.db.subowner.update({
      where: {
        botProfileId_identityId: {
          botProfileId: this.config.BOT_PROFILE_ID,
          identityId: targetBase.id
        }
      },
      data: { status: 'REVOKED', revokedAt: new Date() }
    });
    await this.access.deactivateBotAdmin({ wid: targetWid, sourceKind: KnownAccessSourceKind.SUBOWNER });
    await this.audit.record({
      action: 'owner.subowner.revoked',
      targetJson: { targetWid },
      metadataJson: { botProfileId: this.config.BOT_PROFILE_ID }
    });
    return true;
  }

  async grantSubownerByOwner(ownerActor: ActorIdentityRef, targetWid: string): Promise<boolean> {
    await this.assertBoundOwner(ownerActor);
    const ownerWid = await this.getOwnerWid();
    if (!ownerWid) {
      throw new Error('No bound owner account is available.');
    }
    const [owner, target] = await Promise.all([
      this.identities.ensureIdentity(ownerWid),
      this.identities.ensureIdentity(targetWid)
    ]);
    const subowner = await this.db.subowner.upsert({
      where: {
        botProfileId_identityId: {
          botProfileId: this.config.BOT_PROFILE_ID,
          identityId: target.id
        }
      },
      create: {
        botProfileId: this.config.BOT_PROFILE_ID,
        identityId: target.id,
        grantedByIdentityId: owner.id,
        status: 'ACTIVE'
      },
      update: {
        grantedByIdentityId: owner.id,
        status: 'ACTIVE',
        revokedAt: null
      }
    });
    await this.access.rememberBotAdmin({
      wid: targetWid,
      sourceKind: KnownAccessSourceKind.SUBOWNER,
      sourceId: subowner.id
    });
    await this.audit.record({
      actorIdentityId: owner.id,
      action: 'owner.subowner.granted',
      targetJson: { targetWid },
      metadataJson: { botProfileId: this.config.BOT_PROFILE_ID, directGrant: true }
    });
    return true;
  }

  private async activeRequestedSession(sessionId: string) {
    const session = await this.db.ownerOtpSession.findFirst({
      where: { id: sessionId, botProfileId: this.config.BOT_PROFILE_ID },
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

  private async isActiveSubowner(identityId: string): Promise<boolean> {
    const subowner = await this.db.subowner.findUnique({
      where: {
        botProfileId_identityId: {
          botProfileId: this.config.BOT_PROFILE_ID,
          identityId
        }
      }
    });
    return subowner?.status === 'ACTIVE';
  }
}

function resolveOwnerDecision(lock: OwnerOnboardingPromptLock): OwnerDecision | null {
  const selected = lock.selectedOptions[0]?.id ?? lock.selectedOptions[0]?.label.toLowerCase();
  if (selected === 'approve' || selected === 'accept') {
    return 'approve';
  }
  if (selected === 'refuse') {
    return 'refuse';
  }
  if (selected === 'block') {
    return 'block';
  }
  return null;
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

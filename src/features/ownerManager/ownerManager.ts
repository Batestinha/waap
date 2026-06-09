import { OtpPurpose, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../config';
import { prisma } from '../../db/prisma';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { generateOtpCode, hashOtpCode, isOtpCode, otpHashMatches } from './otp';
import { IdentityRepository } from './identityRepository';

const DEFAULT_OTP_MINUTES = 10;
const DEFAULT_MAX_ATTEMPTS = 5;

export interface CreatedSubownerOtp {
  code: string;
  expiresAt: Date;
}

export interface ClaimSubownerResult {
  ok: boolean;
  reason?: string;
  ownerWid?: string;
  claimantIdentityId?: string;
}

export class OwnerManager {
  private readonly identities: IdentityRepository;

  constructor(
    private readonly config: AppConfig,
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
  }

  async handleBotReady(botWid: string): Promise<void> {
    if (!botWid) {
      throw new Error('Cannot bootstrap owner without a current bot WhatsApp ID');
    }

    await this.identities.ensureIdentity(botWid);
    const now = new Date();
    const existing = await this.db.botInstance.findUnique({
      where: { id: this.config.BOT_INSTANCE_ID }
    });

    if (!existing) {
      await this.db.botInstance.create({
        data: {
          id: this.config.BOT_INSTANCE_ID,
          boundWid: botWid,
          firstSeenAt: now,
          lastReadyAt: now
        }
      });
      await this.audit.record({
        action: 'owner.bound',
        targetJson: { botWid },
        metadataJson: { botInstanceId: this.config.BOT_INSTANCE_ID }
      });
      return;
    }

    if (existing.boundWid && existing.boundWid !== botWid) {
      const canRebind = this.config.NODE_ENV === 'development' && this.config.ALLOW_WA_REBIND_IN_DEV;
      if (!canRebind) {
        throw new Error(
          `Bot instance is bound to ${existing.boundWid}, but current WhatsApp session is ${botWid}. Refusing to start.`
        );
      }
      await this.db.botInstance.update({
        where: { id: existing.id },
        data: { boundWid: botWid, lastReadyAt: now }
      });
      await this.audit.record({
        action: 'owner.rebound.development',
        targetJson: { previousWid: existing.boundWid, botWid },
        metadataJson: { botInstanceId: this.config.BOT_INSTANCE_ID }
      });
      return;
    }

    await this.db.botInstance.update({
      where: { id: existing.id },
      data: {
        boundWid: existing.boundWid ?? botWid,
        firstSeenAt: existing.firstSeenAt ?? now,
        lastReadyAt: now
      }
    });
  }

  async getOwnerWid(): Promise<string | null> {
    const instance = await this.db.botInstance.findUnique({
      where: { id: this.config.BOT_INSTANCE_ID }
    });
    return instance?.boundWid ?? null;
  }

  async assertBoundOwner(wid: string): Promise<void> {
    const ownerWid = await this.getOwnerWid();
    if (!ownerWid || ownerWid !== wid) {
      throw new Error('Only the bound owner account can run this owner-manager command.');
    }
  }

  async createSubownerOtp(requesterWid: string): Promise<CreatedSubownerOtp> {
    await this.assertBoundOwner(requesterWid);
    const requester = await this.identities.ensureIdentity(requesterWid);
    const code = generateOtpCode();
    const expiresAt = new Date(Date.now() + DEFAULT_OTP_MINUTES * 60_000);

    await this.db.otpToken.create({
      data: {
        codeHash: hashOtpCode(code, this.config.SECRET_ENCRYPTION_KEY),
        purpose: OtpPurpose.NEW_SUBOWNER,
        createdByIdentityId: requester.id,
        expiresAt,
        maxAttempts: DEFAULT_MAX_ATTEMPTS
      }
    });

    await this.audit.record({
      actorIdentityId: requester.id,
      action: 'owner.subowner_otp.created',
      metadataJson: { expiresAt, maxAttempts: DEFAULT_MAX_ATTEMPTS }
    });

    return { code, expiresAt };
  }

  async claimSubowner(codeInput: string, claimantWid: string, isPrivateChat: boolean): Promise<ClaimSubownerResult> {
    const code = codeInput.trim();
    if (!isPrivateChat) {
      return { ok: false, reason: 'Subowner claims must happen in a private chat.' };
    }
    if (!isOtpCode(code)) {
      return { ok: false, reason: 'Claim code must be a 9-digit OTP.' };
    }

    const codeHash = hashOtpCode(code, this.config.SECRET_ENCRYPTION_KEY);
    const now = new Date();
    const candidates = await this.db.otpToken.findMany({
      where: {
        purpose: OtpPurpose.NEW_SUBOWNER,
        consumedAt: null,
        expiresAt: { gt: now }
      },
      orderBy: { createdAt: 'desc' }
    });

    const token = candidates.find((candidate) => otpHashMatches(candidate.codeHash, codeHash));
    if (!token) {
      return { ok: false, reason: 'No active claim token matched that OTP.' };
    }

    if (token.attempts >= token.maxAttempts) {
      return { ok: false, reason: 'That claim token has exceeded its attempt limit.' };
    }

    const claimant = await this.identities.ensureIdentity(claimantWid);
    await this.db.$transaction(async (tx) => {
      await tx.otpToken.update({
        where: { id: token.id },
        data: {
          attempts: { increment: 1 },
          claimedByIdentityId: claimant.id,
          consumedAt: now
        }
      });
      await tx.subowner.upsert({
        where: { identityId: claimant.id },
        create: {
          identityId: claimant.id,
          grantedByIdentityId: token.createdByIdentityId,
          status: 'ACTIVE'
        },
        update: {
          grantedByIdentityId: token.createdByIdentityId,
          status: 'ACTIVE',
          revokedAt: null
        }
      });
      await tx.auditLog.create({
        data: {
          actorIdentityId: claimant.id,
          action: 'subowner.claimed',
          targetJson: { tokenId: token.id }
        }
      });
    });

    const ownerWid = await this.getOwnerWid();
    return {
      ok: true,
      claimantIdentityId: claimant.id,
      ...(ownerWid ? { ownerWid } : {})
    };
  }
}

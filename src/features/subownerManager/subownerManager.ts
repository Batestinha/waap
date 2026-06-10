import { KnownAccessSourceKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { IdentityRepository } from '../ownerManager/identityRepository';
import { IdentityAccessService } from '../../authz/accessPlanes';
import { IdentityResolver } from '../../identity/identityResolver';

export interface RevokeSubownerResult {
  ok: boolean;
  reason?: string;
}

export class SubownerManager {
  private readonly identities: IdentityRepository;
  private readonly identityResolver: IdentityResolver;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
    this.identityResolver = new IdentityResolver(db);
    this.access = new IdentityAccessService(db);
  }

  async isActiveSubowner(wid: string): Promise<boolean> {
    const identityBase = await this.identityResolver.findByWid(wid);
    const identity = identityBase
      ? await this.db.waIdentity.findUnique({
          where: { id: identityBase.id },
          include: { subowner: true }
        })
      : null;
    return identity?.subowner?.status === 'ACTIVE';
  }

  async assertSubowner(wid: string): Promise<void> {
    if (!(await this.isActiveSubowner(wid))) {
      throw new Error('Only active subowners can run this command.');
    }
  }

  async listSubowners(): Promise<Array<{ wid: string; displayName: string | null; createdAt: Date }>> {
    const rows = await this.db.subowner.findMany({
      where: { status: 'ACTIVE' },
      include: { identity: true },
      orderBy: { createdAt: 'asc' }
    });
    return rows.map((row) => ({
      wid: row.identity.wid,
      displayName: row.identity.displayName,
      createdAt: row.createdAt
    }));
  }

  async revokeSubowner(revokerWid: string, targetWid: string, confirmed: boolean): Promise<RevokeSubownerResult> {
    await this.assertSubowner(revokerWid);
    const revoker = await this.identities.ensureIdentity(revokerWid);
    const targetBase = await this.identityResolver.findByWid(targetWid);
    const target = targetBase
      ? await this.db.waIdentity.findUnique({
          where: { id: targetBase.id },
          include: { subowner: true }
        })
      : null;

    if (!target?.subowner || target.subowner.status !== 'ACTIVE') {
      return { ok: false, reason: 'Target is not an active subowner.' };
    }

    const activeCount = await this.db.subowner.count({ where: { status: 'ACTIVE' } });
    const isSelf = await this.identityResolver.matches(revokerWid, targetWid);
    if (isSelf && activeCount > 1) {
      return { ok: false, reason: 'A subowner cannot revoke themselves while other subowners exist.' };
    }
    if (isSelf && !confirmed) {
      return { ok: false, reason: 'You are the last subowner. Repeat with CONFIRM to revoke yourself.' };
    }

    // TODO: Require quorum-based revocation for high-risk deployments.
    await this.db.subowner.update({
      where: { identityId: target.id },
      data: {
        status: 'REVOKED',
        revokedAt: new Date()
      }
    });
    await this.access.deactivateBotAdmin({ wid: targetWid, sourceKind: KnownAccessSourceKind.SUBOWNER });
    await this.audit.record({
      actorIdentityId: revoker.id,
      action: 'subowner.revoked',
      targetJson: { targetWid }
    });

    return { ok: true };
  }

  async recentAudit(limit = 10): Promise<Array<{ action: string; createdAt: Date; actorWid: string | null; targetJson: unknown }>> {
    const rows = await this.db.auditLog.findMany({
      where: {
        action: { startsWith: 'subowner.' }
      },
      include: { actor: true },
      orderBy: { createdAt: 'desc' },
      take: limit
    });

    return rows.map((row) => ({
      action: row.action,
      createdAt: row.createdAt,
      actorWid: row.actor?.wid ?? null,
      targetJson: row.targetJson
    }));
  }
}

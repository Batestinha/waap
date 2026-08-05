import { KnownAccessSourceKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { IdentityAccessService } from '../authz/accessPlanes';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';

export interface RevokeSubownerResult {
  ok: boolean;
  reason?: string;
}

export class SubownerManager {
  private readonly identityAddresses: IdentityAddressService;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.identityAddresses = new IdentityAddressService(db);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
  }

  async isActiveSubowner(wid: string): Promise<boolean> {
    const identityBase = await this.identityAddresses.findByWid(wid);
    const subowner = identityBase
      ? await this.db.subowner.findUnique({
          where: {
            whatsAppAccountId_identityId: {
              whatsAppAccountId: this.whatsAppAccountId,
              identityId: identityBase.id
            }
          }
        })
      : null;
    return subowner?.status === 'ACTIVE';
  }

  async assertSubowner(wid: string): Promise<void> {
    if (!(await this.isActiveSubowner(wid))) {
      throw new Error('Only active subowners can run this command.');
    }
  }

  async listSubowners(): Promise<Array<{
    identityId: string;
    wid: string;
    lid?: string | undefined;
    displayName: string | null;
    createdAt: Date;
  }>> {
    const rows = await this.db.subowner.findMany({
      where: { whatsAppAccountId: this.whatsAppAccountId, status: 'ACTIVE' },
      include: { identity: true },
      orderBy: { createdAt: 'asc' }
    });
    return Promise.all(rows.map(async (row) => {
      const address = await this.identityAddresses.resolveStableIdentityById(row.identityId, 'web');
      return {
        identityId: address.identityId,
        wid: address.canonicalWid,
        ...(address.lidWid ? { lid: address.lidWid } : {}),
        displayName: address.displayName ?? row.identity.displayName,
        createdAt: row.createdAt
      };
    }));
  }

  async revokeSubowner(revokerWid: string, targetWid: string, confirmed: boolean): Promise<RevokeSubownerResult> {
    await this.assertSubowner(revokerWid);
    const revoker = await this.identityAddresses.ensureIdentity(revokerWid);
    const targetBase = await this.identityAddresses.findByWid(targetWid);
    const targetSubowner = targetBase
      ? await this.db.subowner.findUnique({
          where: {
            whatsAppAccountId_identityId: {
              whatsAppAccountId: this.whatsAppAccountId,
              identityId: targetBase.id
            }
          }
        })
      : null;

    if (!targetBase || targetSubowner?.status !== 'ACTIVE') {
      return { ok: false, reason: 'Target is not an active subowner.' };
    }

    const activeCount = await this.db.subowner.count({
      where: { whatsAppAccountId: this.whatsAppAccountId, status: 'ACTIVE' }
    });
    const isSelf = revoker.id === targetBase.id;
    if (isSelf && activeCount > 1) {
      return { ok: false, reason: 'A subowner cannot revoke themselves while other subowners exist.' };
    }
    if (isSelf && !confirmed) {
      return { ok: false, reason: 'You are the last subowner. Repeat with CONFIRM to revoke yourself.' };
    }

    // TODO: Require quorum-based revocation for high-risk deployments.
    await this.db.subowner.update({
      where: {
        whatsAppAccountId_identityId: {
          whatsAppAccountId: this.whatsAppAccountId,
          identityId: targetBase.id
        }
      },
      data: {
        status: 'REVOKED',
        revokedAt: new Date()
      }
    });
    await this.access.deactivateBotAdminForIdentity({
      identityId: targetBase.id,
      sourceKind: KnownAccessSourceKind.SUBOWNER
    });
    await this.audit.record({
      actorIdentityId: revoker.id,
      action: 'subowner.revoked',
      targetJson: { targetWid },
      metadataJson: { whatsAppAccountId: this.whatsAppAccountId }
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

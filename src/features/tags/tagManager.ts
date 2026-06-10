import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { IdentityRepository } from '../ownerManager/identityRepository';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { formatUserLabel } from '../../identity/userLabel';
import { IdentityResolver } from '../../identity/identityResolver';

export class TagManager {
  private readonly identities: IdentityRepository;
  private readonly identityResolver: IdentityResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
    this.identityResolver = new IdentityResolver(db);
  }

  async list(targetWid: string, scopeId: string): Promise<string[]> {
    const target = await this.identityResolver.findByWid(targetWid);
    if (!target) {
      return [];
    }
    const tags = await this.db.tag.findMany({
      where: {
        identityId: target.id,
        scopeId,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
      },
      orderBy: { key: 'asc' }
    });
    return tags.map((tag) => `${tag.key}=${tag.value}`);
  }

  async assign(input: {
    actorWid: string;
    targetWid: string;
    scopeId: string;
    key: string;
    value: string;
    expiresAt?: Date | undefined;
  }): Promise<void> {
    const [actor, target] = await Promise.all([
      this.identities.ensureIdentity(input.actorWid),
      this.identities.ensureIdentity(input.targetWid)
    ]);
    const data: Prisma.TagUncheckedCreateInput = {
      identityId: target.id,
      scopeId: input.scopeId,
      key: input.key,
      value: input.value,
      assignedByIdentityId: actor.id,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {})
    };
    await this.db.tag.create({ data });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: input.scopeId,
      action: 'tag.assigned',
      targetJson: { targetWid: input.targetWid, key: input.key, value: input.value }
    });
  }

  async revoke(input: { actorWid: string; targetWid: string; scopeId: string; key: string }): Promise<number> {
    const [actor, target] = await Promise.all([
      this.identities.ensureIdentity(input.actorWid),
      this.identityResolver.findByWid(input.targetWid)
    ]);
    if (!target) {
      return 0;
    }
    const deleted = await this.db.tag.deleteMany({
      where: {
        identityId: target.id,
        scopeId: input.scopeId,
        key: input.key
      }
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: input.scopeId,
      action: 'tag.revoked',
      targetJson: { targetWid: input.targetWid, key: input.key, count: deleted.count }
    });
    return deleted.count;
  }

  async search(scopeId: string, key: string, value: string): Promise<string[]> {
    const tags = await this.db.tag.findMany({
      where: {
        scopeId,
        key,
        value,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
      },
      include: { identity: true },
      orderBy: { createdAt: 'desc' }
    });
    return tags.map((tag) => formatUserLabel(tag.identity.wid, tag.identity.displayName));
  }
}

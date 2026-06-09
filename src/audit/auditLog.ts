import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';

export interface AuditRecordInput {
  actorIdentityId?: string | undefined;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  action: string;
  targetJson?: unknown;
  metadataJson?: unknown;
}

export interface AuditLogger {
  record(input: AuditRecordInput): Promise<void>;
}

export class PrismaAuditLogger implements AuditLogger {
  constructor(private readonly db: PrismaClient = prisma) {}

  async record(input: AuditRecordInput): Promise<void> {
    const data: Prisma.AuditLogUncheckedCreateInput = {
      action: input.action,
      ...(input.actorIdentityId === undefined ? {} : { actorIdentityId: input.actorIdentityId }),
      ...(input.scopeId === undefined ? {} : { scopeId: input.scopeId }),
      ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
      ...(input.targetJson === undefined ? {} : { targetJson: input.targetJson as Prisma.InputJsonValue }),
      ...(input.metadataJson === undefined ? {} : { metadataJson: input.metadataJson as Prisma.InputJsonValue })
    };

    await this.db.auditLog.create({
      data
    });
  }
}

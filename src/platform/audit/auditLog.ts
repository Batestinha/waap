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

    await createAuditRow(this.db, data);
  }
}

/**
 * B.2 (12-10): with Bot Profiles v2 a plugin's scope id is its unit's, and a unit made since the switch (a new chat's own
 * group unit, unit-<md5>, or a community rooted there) is no Bot Profile, which AuditLog.scopeId references. The row then
 * keeps the unit in its metadata instead of failing the work that wrote it (12-10: MAG's plugin jobs failed).
 */
export async function createAuditRow(db: Pick<PrismaClient, 'auditLog'>, data: Prisma.AuditLogUncheckedCreateInput): Promise<{ id: string }> {
  try {
    return await db.auditLog.create({ data });
  } catch (error) {
    if (typeof data.scopeId !== 'string' || !isScopeForeignKeyError(error)) throw error;
    const { scopeId: unitId, ...rest } = data;
    return await db.auditLog.create({ data: { ...rest, metadataJson: withUnitId(data.metadataJson, unitId) } });
  }
}

function isScopeForeignKeyError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003'
    && /scopeId/u.test(`${String((error.meta as { field_name?: unknown } | undefined)?.field_name ?? '')} ${error.message}`);
}

function withUnitId(metadata: unknown, unitId: string): Prisma.InputJsonValue {
  return (metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? { ...(metadata as Record<string, unknown>), unitId }
    : metadata === undefined ? { unitId } : { value: metadata, unitId }) as Prisma.InputJsonValue;
}

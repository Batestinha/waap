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
 * AuditLog.scopeId references Unit (12-14; before, Bot Profiles): a plugin's scope id is its unit's. An action on a Bot
 * Profile itself (the console's plugin enable/config, a new profile) whose id is no unit keeps the profile id in its
 * metadata as botProfileId instead of failing the work that wrote it.
 */
export async function createAuditRow(db: Pick<PrismaClient, 'auditLog'>, data: Prisma.AuditLogUncheckedCreateInput): Promise<{ id: string }> {
  try {
    return await db.auditLog.create({ data });
  } catch (error) {
    if (typeof data.scopeId !== 'string' || !isScopeForeignKeyError(error)) throw error;
    const { scopeId: botProfileId, ...rest } = data;
    return await db.auditLog.create({ data: { ...rest, metadataJson: withMetadata(data.metadataJson, 'botProfileId', botProfileId) } });
  }
}

function isScopeForeignKeyError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003'
    && /scopeId/u.test(`${String((error.meta as { field_name?: unknown } | undefined)?.field_name ?? '')} ${error.message}`);
}

function withMetadata(metadata: unknown, key: string, value: string): Prisma.InputJsonValue {
  return (metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? { ...(metadata as Record<string, unknown>), [key]: value }
    : metadata === undefined ? { [key]: value } : { value: metadata, [key]: value }) as Prisma.InputJsonValue;
}

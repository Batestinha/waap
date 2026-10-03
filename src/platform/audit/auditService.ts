import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { IdentityAddressService } from '../identity/identityAddressService';

const auditInclude = Prisma.validator<Prisma.AuditLogInclude>()({
  actor: {
    select: {
      wid: true,
      displayName: true
    }
  },
  scope: {
    select: {
      id: true,
      name: true
    }
  },
  group: {
    select: {
      id: true,
      chatId: true,
      displayName: true
    }
  }
});

type AuditRow = Prisma.AuditLogGetPayload<{ include: typeof auditInclude }>;

export interface AuditEventRecord {
  id: string;
  createdAt: Date;
  action: string;
  actorWid?: string | null | undefined;
  actorDisplayName?: string | null | undefined;
  scopeId?: string | null | undefined;
  scopeName?: string | null | undefined;
  groupId?: string | null | undefined;
  groupChatId?: string | null | undefined;
  groupDisplayName?: string | null | undefined;
  targetJson?: unknown;
  metadataJson?: unknown;
}

export interface AuditQueryFilters {
  action?: string | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  actorWid?: string | undefined;
  target?: string | undefined;
  limit?: number | undefined;
}

export class AuditService {
  private readonly identities: IdentityAddressService;

  constructor(private readonly db: PrismaClient = prisma) {
    this.identities = new IdentityAddressService(db);
  }

  async listRecentAuditEvents(input: {
    action?: string | undefined;
    limit: number;
  }): Promise<AuditEventRecord[]> {
    return this.collectMatchingRows({
      ...(input.action ? { action: input.action } : {}),
      limit: input.limit
    });
  }

  async searchAuditEvents(input: AuditQueryFilters & { action: string; limit: number }): Promise<AuditEventRecord[]> {
    return this.collectMatchingRows(input);
  }

  async getAuditEvent(auditId: string): Promise<AuditEventRecord | null> {
    const row = await this.db.auditLog.findUnique({
      where: { id: auditId },
      include: auditInclude
    });
    return row ? toAuditEventRecord(row) : null;
  }

  async exportAuditEvents(
    input: AuditQueryFilters & { action?: string | undefined },
    onEvent: (event: AuditEventRecord) => Promise<void> | void,
    batchSize = 250
  ): Promise<number> {
    let count = 0;
    for await (const event of this.iterateAuditEvents(input, batchSize)) {
      await onEvent(event);
      count += 1;
    }
    return count;
  }

  private async collectMatchingRows(
    input: AuditQueryFilters & { limit: number; action?: string | undefined }
  ): Promise<AuditEventRecord[]> {
    const limit = Math.max(1, input.limit);
    const rows: AuditEventRecord[] = [];
    for await (const event of this.iterateAuditEvents(input, Math.max(limit * 4, 100))) {
      rows.push(event);
      if (rows.length >= limit) {
        break;
      }
    }
    return rows;
  }

  private async *iterateAuditEvents(
    input: AuditQueryFilters & { action?: string | undefined },
    batchSize: number
  ): AsyncGenerator<AuditEventRecord> {
    const actorIdentityId = input.actorWid ? await this.resolveActorIdentityId(input.actorWid) : undefined;
    if (input.actorWid && actorIdentityId === null) {
      return;
    }

    let skip = 0;
    while (true) {
      const rows = await this.db.auditLog.findMany({
        where: buildWhere({
          ...(input.action ? { action: input.action } : {}),
          ...(input.since ? { since: input.since } : {}),
          ...(input.until ? { until: input.until } : {}),
          ...(actorIdentityId ? { actorIdentityId } : {})
        }),
        include: auditInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: batchSize
      });
      if (rows.length === 0) {
        break;
      }

      skip += rows.length;
      for (const row of rows) {
        if (input.target && !matchesAuditTarget(row, input.target)) {
          continue;
        }
        yield toAuditEventRecord(row);
      }
    }
  }

  private async resolveActorIdentityId(wid: string): Promise<string | null> {
    const identity = await this.identities.findByWid(wid);
    return identity?.id ?? null;
  }
}

function buildWhere(input: {
  action?: string | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  actorIdentityId?: string | undefined;
}): Prisma.AuditLogWhereInput {
  return {
    ...(input.action ? { action: { startsWith: input.action } } : {}),
    ...((input.since || input.until)
      ? {
          createdAt: {
            ...(input.since ? { gte: input.since } : {}),
            ...(input.until ? { lt: input.until } : {})
          }
        }
      : {}),
    ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {})
  };
}

function toAuditEventRecord(row: AuditRow): AuditEventRecord {
  return {
    id: row.id,
    createdAt: row.createdAt,
    action: row.action,
    actorWid: row.actor?.wid,
    actorDisplayName: row.actor?.displayName,
    scopeId: row.scope?.id ?? row.scopeId,
    scopeName: row.scope?.name,
    groupId: row.group?.id ?? row.groupId,
    groupChatId: row.group?.chatId,
    groupDisplayName: row.group?.displayName,
    ...(row.targetJson === null ? {} : { targetJson: row.targetJson }),
    ...(row.metadataJson === null ? {} : { metadataJson: row.metadataJson })
  };
}

function matchesAuditTarget(row: AuditRow, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return true;
  }
  return [
    row.targetJson,
    row.metadataJson,
    row.scope?.id,
    row.scope?.name,
    row.group?.chatId,
    row.group?.displayName
  ].some((value) => valueMatchesQuery(value, normalized));
}

function valueMatchesQuery(value: unknown, query: string): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string') {
    return value.toLowerCase().includes(query);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value).toLowerCase().includes(query);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => valueMatchesQuery(entry, query));
  }
  if (typeof value === 'object') {
    return Object.entries(value).some(([key, entry]) =>
      key.toLowerCase().includes(query) || valueMatchesQuery(entry, query)
    );
  }
  return false;
}

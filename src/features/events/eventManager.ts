import { EventStatus, Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { IdentityRepository } from '../ownerManager/identityRepository';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';

export interface CreateEventInput {
  actorWid: string;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  title: string;
  description?: string | undefined;
  location?: string | undefined;
  startsAt: Date;
  endsAt?: Date | undefined;
  timezone: string;
  sourcePollId?: string | undefined;
}

export class EventManager {
  private readonly identities: IdentityRepository;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
  }

  async createEvent(input: CreateEventInput): Promise<string> {
    const actor = await this.identities.ensureIdentity(input.actorWid);
    const data: Prisma.EventRecordUncheckedCreateInput = {
      title: input.title,
      startsAt: input.startsAt,
      timezone: input.timezone,
      status: EventStatus.ACTIVE,
      createdByIdentityId: actor.id,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.location ? { location: input.location } : {}),
      ...(input.endsAt ? { endsAt: input.endsAt } : {}),
      ...(input.sourcePollId ? { sourcePollId: input.sourcePollId } : {})
    };
    const event = await this.db.eventRecord.create({ data });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: input.scopeId,
      groupId: input.groupId,
      action: 'event.created',
      targetJson: { eventId: event.id }
    });
    return event.id;
  }

  async listEvents(scopeId?: string): Promise<Array<{ id: string; title: string; startsAt: Date; status: EventStatus }>> {
    return this.db.eventRecord.findMany({
      where: {
        ...(scopeId ? { scopeId } : {}),
        status: { not: EventStatus.CANCELLED }
      },
      select: { id: true, title: true, startsAt: true, status: true },
      orderBy: { startsAt: 'asc' },
      take: 20
    });
  }

  async cancelEvent(eventId: string, actorWid: string): Promise<void> {
    const actor = await this.identities.ensureIdentity(actorWid);
    const event = await this.db.eventRecord.update({
      where: { id: eventId },
      data: { status: EventStatus.CANCELLED }
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: event.scopeId ?? undefined,
      groupId: event.groupId ?? undefined,
      action: 'event.cancelled',
      targetJson: { eventId }
    });
  }
}

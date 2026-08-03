import { OutboxStatus, Prisma, type OutboxMessage, type PrismaClient } from '@prisma/client';
import type { AuditLogger } from '../audit/auditLog';
import { PrismaAuditLogger } from '../audit/auditLog';
import { prisma } from '../db/prisma';
import type { PrivateDeliveryFallback, QuotePolicy, ScheduledEventInput, TransportAdapter } from '../transport/transportTypes';
import { resolveRuntimeBindingId } from '../tenancy/accountTenant';

export type OutboxPayload =
  | {
      kind: 'text';
      text: string;
      idempotencyKey?: string | undefined;
      quotePolicy?: QuotePolicy | undefined;
      quotedMessageId?: string | undefined;
      privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
    }
  | { kind: 'poll'; question: string; options: string[]; allowMultipleAnswers?: boolean | undefined }
  | { kind: 'scheduled-event'; event: SerializedScheduledEvent };

export interface SerializedScheduledEvent {
  title: string;
  description?: string | undefined;
  location?: string | undefined;
  startsAt: string;
  endsAt?: string | undefined;
  timezone: string;
}

const OUTBOX_SEND_DELAY_MS = 750;
const MAX_OUTBOX_ATTEMPTS = 5;

export type OutboxRetryResult =
  | { kind: 'not-found'; id: string }
  | {
      kind: 'noop';
      reason: 'already-pending' | 'already-retrying' | 'already-sent';
      outboxId: string;
      status: OutboxStatus;
      attempts: number;
      lastError?: string | null | undefined;
    }
  | {
      kind: 'updated';
      outboxId: string;
      previousStatus: 'FAILED';
      status: 'PENDING';
      attempts: number;
      lastError?: string | null | undefined;
    };

export class OutboxService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId()
  ) {}

  async enqueue(input: { dedupeKey: string; chatId: string; payload: OutboxPayload }): Promise<string> {
    const row = await this.db.outboxMessage.upsert({
      where: { dedupeKey: input.dedupeKey },
      create: {
        runtimeBindingId: this.runtimeBindingId,
        dedupeKey: input.dedupeKey,
        chatId: input.chatId,
        payloadJson: input.payload as unknown as Prisma.InputJsonValue,
        status: OutboxStatus.PENDING
      },
      update: {}
    });
    return row.id;
  }

  async countSendable(): Promise<number> {
    return this.db.outboxMessage.count({
      where: this.sendableWhere()
    });
  }

  async sendPending(transport: TransportAdapter, limit = 25): Promise<number> {
    const rows = await this.db.outboxMessage.findMany({
      where: {
        ...this.sendableWhere()
      },
      orderBy: { createdAt: 'asc' },
      take: limit
    });
    let sent = 0;
    for (const row of rows) {
      const claimedAttempts = row.attempts + 1;
      const claimed = await this.db.outboxMessage.updateMany({
        where: {
          id: row.id,
          status: row.status,
          attempts: row.attempts
        },
        data: {
          status: OutboxStatus.RETRYING,
          attempts: { increment: 1 }
        }
      });
      if (claimed.count !== 1) {
        continue;
      }

      try {
        const payload = readOutboxPayload(row);
        if (payload.kind === 'text') {
          await transport.sendText(row.chatId, payload.text, {
            ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
            ...(payload.quotePolicy ? { quotePolicy: payload.quotePolicy } : {}),
            ...(payload.quotedMessageId ? { quotedMessageId: payload.quotedMessageId } : {}),
            ...(payload.privateDeliveryFallback ? { privateDeliveryFallback: payload.privateDeliveryFallback } : {})
          });
        } else if (payload.kind === 'poll') {
          await transport.sendPoll(row.chatId, payload.question, payload.options, {
            ...(payload.allowMultipleAnswers !== undefined ? { allowMultipleAnswers: payload.allowMultipleAnswers } : {})
          });
        } else if (payload.kind === 'scheduled-event') {
          await transport.sendScheduledEvent(row.chatId, deserializeScheduledEvent(payload.event));
        }
        await this.db.outboxMessage.update({
          where: { id: row.id },
          data: { status: OutboxStatus.SENT, sentAt: new Date(), lastError: null }
        });
        if (row.lastError) {
          await this.audit.record({
            action: 'outbox.sent_after_retry',
            targetJson: {
              outboxId: row.id,
              chatId: row.chatId,
              attempts: claimedAttempts
            },
            metadataJson: {
              lastError: row.lastError
            }
          }).catch(() => undefined);
        }
        sent += 1;
        await sleep(OUTBOX_SEND_DELAY_MS);
      } catch (error) {
        await this.db.outboxMessage.update({
          where: { id: row.id },
          data: {
            status: claimedAttempts >= MAX_OUTBOX_ATTEMPTS ? OutboxStatus.FAILED : OutboxStatus.RETRYING,
            lastError: error instanceof Error ? error.message : String(error)
          }
        });
      }
    }
    return sent;
  }

  async retryOutboxMessage(input: { id: string; actorWid?: string | undefined }): Promise<OutboxRetryResult> {
    const row = await this.db.outboxMessage.findUnique({
      where: { id: input.id }
    });
    if (!row) {
      return { kind: 'not-found', id: input.id };
    }

    if (row.status === OutboxStatus.PENDING) {
      return {
        kind: 'noop',
        reason: 'already-pending',
        outboxId: row.id,
        status: row.status,
        attempts: row.attempts,
        ...(row.lastError ? { lastError: row.lastError } : {})
      };
    }
    if (row.status === OutboxStatus.RETRYING) {
      return {
        kind: 'noop',
        reason: 'already-retrying',
        outboxId: row.id,
        status: row.status,
        attempts: row.attempts,
        ...(row.lastError ? { lastError: row.lastError } : {})
      };
    }
    if (row.status === OutboxStatus.SENT) {
      return {
        kind: 'noop',
        reason: 'already-sent',
        outboxId: row.id,
        status: row.status,
        attempts: row.attempts,
        ...(row.lastError ? { lastError: row.lastError } : {})
      };
    }

    const updated = await this.db.outboxMessage.updateMany({
      where: {
        id: row.id,
        status: OutboxStatus.FAILED
      },
      data: {
        status: OutboxStatus.PENDING
      }
    });
    if (updated.count !== 1) {
      const current = await this.db.outboxMessage.findUnique({
        where: { id: input.id }
      });
      if (!current) {
        return { kind: 'not-found', id: input.id };
      }
      return current.status === OutboxStatus.SENT
        ? {
            kind: 'noop',
            reason: 'already-sent',
            outboxId: current.id,
            status: current.status,
            attempts: current.attempts,
            ...(current.lastError ? { lastError: current.lastError } : {})
          }
        : current.status === OutboxStatus.RETRYING
          ? {
              kind: 'noop',
              reason: 'already-retrying',
              outboxId: current.id,
              status: current.status,
              attempts: current.attempts,
              ...(current.lastError ? { lastError: current.lastError } : {})
            }
          : {
              kind: 'noop',
              reason: 'already-pending',
              outboxId: current.id,
              status: current.status,
              attempts: current.attempts,
              ...(current.lastError ? { lastError: current.lastError } : {})
            };
    }

    const actorIdentityId = input.actorWid ? await this.resolveActorIdentityId(input.actorWid) : null;
    await this.audit.record({
      ...(actorIdentityId ? { actorIdentityId } : {}),
      action: 'ops.outbox.retry',
      targetJson: {
        outboxId: row.id,
        chatId: row.chatId,
        previousStatus: row.status,
        newStatus: OutboxStatus.PENDING,
        attempts: row.attempts
      },
      ...(row.lastError ? { metadataJson: { lastError: row.lastError } } : {})
    });

    return {
      kind: 'updated',
      outboxId: row.id,
      previousStatus: OutboxStatus.FAILED,
      status: OutboxStatus.PENDING,
      attempts: row.attempts,
      ...(row.lastError ? { lastError: row.lastError } : {})
    };
  }

  private sendableWhere(): Prisma.OutboxMessageWhereInput {
    return {
      runtimeBindingId: this.runtimeBindingId,
      status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
    };
  }

  private async resolveActorIdentityId(actorWid: string): Promise<string | null> {
    const identity = await this.db.waIdentity.findUnique({
      where: { wid: actorWid },
      select: { id: true }
    });
    return identity?.id ?? null;
  }
}

function readOutboxPayload(row: Pick<OutboxMessage, 'payloadJson'>): OutboxPayload {
  return row.payloadJson as OutboxPayload;
}

export function serializeScheduledEvent(event: ScheduledEventInput): SerializedScheduledEvent {
  return {
    title: event.title,
    ...(event.description ? { description: event.description } : {}),
    ...(event.location ? { location: event.location } : {}),
    startsAt: event.startsAt.toISOString(),
    ...(event.endsAt ? { endsAt: event.endsAt.toISOString() } : {}),
    timezone: event.timezone
  };
}

function deserializeScheduledEvent(event: SerializedScheduledEvent): ScheduledEventInput {
  return {
    title: event.title,
    ...(event.description ? { description: event.description } : {}),
    ...(event.location ? { location: event.location } : {}),
    startsAt: new Date(event.startsAt),
    ...(event.endsAt ? { endsAt: new Date(event.endsAt) } : {}),
    timezone: event.timezone
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

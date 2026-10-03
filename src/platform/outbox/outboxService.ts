import type { TemplateMessageMentions } from '../../../packages/plugin-sdk/src/templates';
import {
  OutboxDeliveryClass,
  OutboxStatus,
  Prisma,
  type OutboxMessage,
  type PrismaClient
} from '@prisma/client';
import type { AuditLogger } from '../audit/auditLog';
import { PrismaAuditLogger } from '../audit/auditLog';
import { prisma } from '../db/prisma';
import type { NativeUrlPreview, PrivateDeliveryFallback, QuotePolicy, ScheduledEventInput, TransportAdapter } from '../transport/transportTypes';
import { resolveRuntimeBindingId } from '../tenancy/accountTenant';

export type OutboxPayload =
  | {
      kind: 'text';
      urlPreview?: NativeUrlPreview | undefined;
      mentionedWids?: TemplateMessageMentions['mentionedWids'];
      inlineMentions?: TemplateMessageMentions['inlineMentions'];
      mentionAll?: TemplateMessageMentions['mentionAll'];
      groupMentions?: TemplateMessageMentions['groupMentions'];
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

export const OUTBOX_SEND_DELAY_MS = 750;
export const OUTBOX_RETRY_DELAY_MS = 60_000;
export const MAX_OUTBOX_ATTEMPTS = 5;
export const INTERACTIVE_FAIRNESS_BURST = 8;

export type OutboxDeliveryTurnResult =
  | { kind: 'empty' }
  | {
      kind: 'claim-lost';
      outboxId: string;
      deliveryClass: OutboxDeliveryClass;
      attempts: number;
      dwellMs: number;
    }
  | {
      kind: 'sent';
      outboxId: string;
      deliveryClass: OutboxDeliveryClass;
      attempts: number;
      createdAt: Date;
      sentAt: Date;
      dwellMs: number;
    }
  | {
      kind: 'retry-scheduled';
      outboxId: string;
      deliveryClass: OutboxDeliveryClass;
      attempts: number;
      dwellMs: number;
      nextAttemptAt: Date;
      error: string;
    }
  | {
      kind: 'failed';
      outboxId: string;
      deliveryClass: OutboxDeliveryClass;
      attempts: number;
      dwellMs: number;
      error: string;
    };

export interface OutboxServiceOptions {
  now?: (() => Date) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  wake?: ((input: { outboxId: string; reason: string }) => Promise<void>) | undefined;
}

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
  private consecutiveInteractiveSends = 0;
  private readonly now: () => Date;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly wake?: ((input: { outboxId: string; reason: string }) => Promise<void>) | undefined;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(),
    options: OutboxServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.wait = options.sleep ?? sleep;
    this.wake = options.wake;
  }

  async enqueue(input: {
    dedupeKey: string;
    chatId: string;
    payload: OutboxPayload;
    deliveryClass?: OutboxDeliveryClass | undefined;
  }): Promise<string> {
    const deliveryClass = input.deliveryClass ?? OutboxDeliveryClass.BACKGROUND;
    const row = await this.db.outboxMessage.upsert({
      where: { dedupeKey: input.dedupeKey },
      create: {
        runtimeBindingId: this.runtimeBindingId,
        dedupeKey: input.dedupeKey,
        chatId: input.chatId,
        payloadJson: input.payload as unknown as Prisma.InputJsonValue,
        deliveryClass,
        status: OutboxStatus.PENDING
      },
      update: {}
    });
    if (
      deliveryClass === OutboxDeliveryClass.INTERACTIVE
      && row.deliveryClass === OutboxDeliveryClass.BACKGROUND
    ) {
      await this.db.outboxMessage.updateMany({
        where: {
          id: row.id,
          deliveryClass: OutboxDeliveryClass.BACKGROUND,
          status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
        },
        data: {
          deliveryClass: OutboxDeliveryClass.INTERACTIVE
        }
      });
    }
    if (row.status === OutboxStatus.PENDING || row.status === OutboxStatus.RETRYING) {
      await this.wake?.({ outboxId: row.id, reason: 'message-enqueued' });
    }
    return row.id;
  }

  async countSendable(now = this.now()): Promise<number> {
    return this.db.outboxMessage.count({
      where: this.sendableWhere(now)
    });
  }

  async nextRetryAt(now = this.now()): Promise<Date | undefined> {
    const row = await this.db.outboxMessage.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        status: OutboxStatus.RETRYING,
        attempts: { lt: MAX_OUTBOX_ATTEMPTS },
        nextAttemptAt: { gt: now }
      },
      orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: { nextAttemptAt: true }
    });
    return row?.nextAttemptAt ?? undefined;
  }

  async recoverDeliveryFairness(): Promise<number> {
    const rows = await this.db.outboxMessage.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        status: OutboxStatus.SENT,
        sentAt: { not: null }
      },
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      take: INTERACTIVE_FAIRNESS_BURST,
      select: { deliveryClass: true }
    });
    this.consecutiveInteractiveSends = 0;
    for (const row of rows) {
      if (row.deliveryClass !== OutboxDeliveryClass.INTERACTIVE) {
        break;
      }
      this.consecutiveInteractiveSends += 1;
    }
    return this.consecutiveInteractiveSends;
  }

  async sendNext(transport: TransportAdapter): Promise<OutboxDeliveryTurnResult> {
    const selectedAt = this.now();
    const row = await this.selectNext(selectedAt);
    if (!row) {
      return { kind: 'empty' };
    }

    const claimedAttempts = row.attempts + 1;
    const claimed = await this.db.outboxMessage.updateMany({
      where: {
        id: row.id,
        status: row.status,
        attempts: row.attempts,
        deliveryClass: row.deliveryClass,
        OR: [
          { nextAttemptAt: null },
          { nextAttemptAt: { lte: selectedAt } }
        ]
      },
      data: {
        status: OutboxStatus.RETRYING,
        attempts: { increment: 1 },
        nextAttemptAt: new Date(selectedAt.getTime() + OUTBOX_RETRY_DELAY_MS)
      }
    });
    if (claimed.count !== 1) {
      return {
        kind: 'claim-lost',
        outboxId: row.id,
        deliveryClass: row.deliveryClass,
        attempts: claimedAttempts,
        dwellMs: Math.max(0, selectedAt.getTime() - row.createdAt.getTime())
      };
    }

    try {
      await this.deliver(row, transport);
      const sentAt = this.now();
      await this.db.outboxMessage.update({
        where: { id: row.id },
        data: {
          status: OutboxStatus.SENT,
          sentAt,
          nextAttemptAt: null,
          lastError: null
        }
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
      this.recordSuccessfulClass(row.deliveryClass);
      const result: OutboxDeliveryTurnResult = {
        kind: 'sent',
        outboxId: row.id,
        deliveryClass: row.deliveryClass,
        attempts: claimedAttempts,
        createdAt: row.createdAt,
        sentAt,
        dwellMs: Math.max(0, sentAt.getTime() - row.createdAt.getTime())
      };
      await this.wait(OUTBOX_SEND_DELAY_MS);
      return result;
    } catch (error) {
      const failedAt = this.now();
      const errorMessage = error instanceof Error ? error.message : String(error);
      const exhausted = claimedAttempts >= MAX_OUTBOX_ATTEMPTS;
      const nextAttemptAt = exhausted
        ? undefined
        : new Date(failedAt.getTime() + OUTBOX_RETRY_DELAY_MS);
      await this.db.outboxMessage.update({
        where: { id: row.id },
        data: {
          status: exhausted ? OutboxStatus.FAILED : OutboxStatus.RETRYING,
          nextAttemptAt: nextAttemptAt ?? null,
          lastError: errorMessage
        }
      });
      const common = {
        outboxId: row.id,
        deliveryClass: row.deliveryClass,
        attempts: claimedAttempts,
        dwellMs: Math.max(0, failedAt.getTime() - row.createdAt.getTime()),
        error: errorMessage
      };
      return nextAttemptAt
        ? { kind: 'retry-scheduled', ...common, nextAttemptAt }
        : { kind: 'failed', ...common };
    }
  }

  async retryOutboxMessage(input: { id: string; actorIdentityId?: string | undefined }): Promise<OutboxRetryResult> {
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
        status: OutboxStatus.PENDING,
        nextAttemptAt: null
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

    await this.audit.record({
      ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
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
    await this.wake?.({ outboxId: row.id, reason: 'manual-retry' });

    return {
      kind: 'updated',
      outboxId: row.id,
      previousStatus: OutboxStatus.FAILED,
      status: OutboxStatus.PENDING,
      attempts: row.attempts,
      ...(row.lastError ? { lastError: row.lastError } : {})
    };
  }

  private async selectNext(now: Date): Promise<OutboxMessage | undefined> {
    const classOrder = this.consecutiveInteractiveSends >= INTERACTIVE_FAIRNESS_BURST
      ? [OutboxDeliveryClass.BACKGROUND, OutboxDeliveryClass.INTERACTIVE]
      : [OutboxDeliveryClass.INTERACTIVE, OutboxDeliveryClass.BACKGROUND];
    for (const deliveryClass of classOrder) {
      const row = await this.db.outboxMessage.findFirst({
        where: this.sendableWhere(now, deliveryClass),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      });
      if (row) {
        return row;
      }
    }
    return undefined;
  }

  private sendableWhere(now: Date, deliveryClass?: OutboxDeliveryClass): Prisma.OutboxMessageWhereInput {
    return {
      runtimeBindingId: this.runtimeBindingId,
      ...(deliveryClass ? { deliveryClass } : {}),
      AND: [
        {
          OR: [
            { nextAttemptAt: null },
            { nextAttemptAt: { lte: now } }
          ]
        },
        {
          OR: [
            { status: OutboxStatus.PENDING },
            {
              status: OutboxStatus.RETRYING,
              attempts: { lt: MAX_OUTBOX_ATTEMPTS }
            }
          ]
        }
      ]
    };
  }

  private async deliver(row: OutboxMessage, transport: TransportAdapter): Promise<void> {
    const payload = readOutboxPayload(row);
    if (payload.kind === 'text') {
      await transport.sendText(row.chatId, payload.text, {
        ...(payload.urlPreview ? { urlPreview: payload.urlPreview } : {}),
        ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
        ...(payload.quotePolicy ? { quotePolicy: payload.quotePolicy } : {}),
        ...(payload.quotedMessageId ? { quotedMessageId: payload.quotedMessageId } : {}),
            ...(payload.mentionedWids?.length ? { mentionedWids: payload.mentionedWids } : {}),
            ...(payload.inlineMentions ? { inlineMentions: true } : {}),
            ...(payload.mentionAll ? { mentionAll: true } : {}),
            ...(payload.groupMentions?.length ? { groupMentions: payload.groupMentions } : {}),
        ...(payload.privateDeliveryFallback ? { privateDeliveryFallback: payload.privateDeliveryFallback } : {})
      });
      return;
    }
    if (payload.kind === 'poll') {
      await transport.sendPoll(row.chatId, payload.question, payload.options, {
        ...(payload.allowMultipleAnswers !== undefined ? { allowMultipleAnswers: payload.allowMultipleAnswers } : {})
      });
      return;
    }
    await transport.sendScheduledEvent(row.chatId, deserializeScheduledEvent(payload.event));
  }

  private recordSuccessfulClass(deliveryClass: OutboxDeliveryClass): void {
    this.consecutiveInteractiveSends = deliveryClass === OutboxDeliveryClass.INTERACTIVE
      ? Math.min(INTERACTIVE_FAIRNESS_BURST, this.consecutiveInteractiveSends + 1)
      : 0;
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

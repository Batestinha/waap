import { formatPrivateDeliveryFallbackText, normalizePrivateDeliveryFallback } from '../transport/privateDeliveryFallback';
import { statisticsOrigin, type StatisticsTraffic } from '../statistics/context';
import { isDeepStrictEqual } from 'node:util';
import { crewReservedPrivateSend, isPrivateMessageHeldError, type PrivateMessageHeldError } from '../transport/privateMessageSafety';
import { splitTemplateTransportText } from '../templates/resolvedMessage';
import { isDefinitelyNotSentTransportError, isTransportGroupNotFoundError } from '../transport/transportErrors';
import { runWithPaceTier } from '../transport/paceGate';
import { CrewPrivateDelivery, type CrewReservationMarker, type CrewRoute } from '../governance/crews/crewPrivateDelivery';
import { executeNativeOnce } from '../operatorConsole/nativeOperationReceipt';
import { retainRecentComposerSticker } from '../operatorConsole/composerStickerRetention';
import { readFormParent } from '../whatsappControls/formReply';
import type { OperatorContent } from '../operatorConsole/whatsappOperations';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { OutboundSendResult } from '../transport/transportTypes';
import { requiredQuotePolicy } from '../transport/transportTypes';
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
import type { MessageSlotRef, NativeUrlPreview, PrivateDeliveryFallback, QuotePolicy, ScheduledEventInput, TransportAdapter } from '../transport/transportTypes';
import { resolveRuntimeBindingId } from '../tenancy/accountTenant';
import {
  botSendOriginForPlugin,
  currentBotSendOrigin,
  parseBotSendOrigin,
  withBotSendOrigin,
  type BotSendOrigin
} from '../delivery/sendOrigin';

function inheritedTraffic(value: OutboxMessage['payloadJson']) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const traffic = value.statisticsTraffic;
    if (traffic === 'fixture' || traffic === 'unclassified') return traffic;
  }
  return undefined;
}

function operatorPayloadMatches(stored: OutboxMessage['payloadJson'], requested: OutboxPayload) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
  const { statisticsTraffic: _origin, ...content } = stored;
  if (requested.kind === 'operator-message' && requested.content.kind === 'native-form-response')
    return content.kind === 'operator-message' && isDeepStrictEqual(content.content, requested.content);
  return isDeepStrictEqual(content, requested);
}

class IneligiblePrivateDelivery extends Error {}

export type OutboxPayload =
  | { kind:'operator-message'; content:OperatorContent; operatorPrincipalId:string; requestId:string }

  | {
      kind: 'text';
      continuationOfferId?: string | undefined;
      deliveryGuard?: { pluginId: string; unitId: string; input: Record<string, unknown> } | undefined;
      urlPreview?: NativeUrlPreview | undefined;
      mentionedWids?: TemplateMessageMentions['mentionedWids'];
      inlineMentions?: TemplateMessageMentions['inlineMentions'];
      mentionAll?: TemplateMessageMentions['mentionAll'];
      groupMentions?: TemplateMessageMentions['groupMentions'];
      text: string;
      messageSlot?: MessageSlotRef | undefined;
      idempotencyKey?: string | undefined;
      quotePolicy?: QuotePolicy | undefined;
      quotedMessageId?: string | undefined;
      privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
      /** Past this time a message the private-message guard still holds expires (falls back or is dropped). */
      deliverBy?: string | undefined;
      /** Set on a message the crew employer handed to this worker after reserving the worker's budget. */
      crewReservation?: CrewReservationMarker | undefined;
      /** Which part of the account queued this message, restored when it is sent. */
      origin?: BotSendOrigin | undefined;
    }
  | { kind: 'poll'; question: string; options: string[]; allowMultipleAnswers?: boolean | undefined; origin?: BotSendOrigin | undefined }
  | { kind: 'scheduled-event'; event: SerializedScheduledEvent; origin?: BotSendOrigin | undefined };

export interface SerializedScheduledEvent {
  title: string;
  description?: string | undefined;
  location?: string | undefined;
  startsAt: string;
  endsAt?: string | undefined;
  timezone: string;
}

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
  privateDeadlineMissed?: (unitId: string, id: string, deadline: Date) => Promise<void>;
  allowContinuationOffer?: (id: string, chatId: string) => Promise<boolean>;
  allowPluginDelivery?: (guard: NonNullable<Extract<OutboxPayload, { kind: 'text' }>['deliveryGuard']>, recipient: string) => Promise<boolean>;
  /** Worker bots: picks and reserves the crew member that sends a background private text (see CrewPrivateDelivery). */
  crewRoute?: ((row: OutboxMessage, payload: Record<string, unknown>) => Promise<CrewRoute | undefined>) | undefined;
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
  private readonly allowContinuationOffer: OutboxServiceOptions['allowContinuationOffer'];
  private readonly allowPluginDelivery: OutboxServiceOptions['allowPluginDelivery'];
  private readonly privateDeadlineMissed: OutboxServiceOptions['privateDeadlineMissed'];
  private readonly crewRoute: OutboxServiceOptions['crewRoute'];
  private readonly wake?: ((input: { outboxId: string; reason: string }) => Promise<void>) | undefined;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(),
    options: OutboxServiceOptions = {}
  ) {
    this.allowContinuationOffer = options.allowContinuationOffer;
    this.allowPluginDelivery = options.allowPluginDelivery;
    this.privateDeadlineMissed = options.privateDeadlineMissed;
    this.crewRoute = options.crewRoute;
    this.now = options.now ?? (() => new Date());
    this.wake = options.wake;
  }

  async enqueue(input: {
    dedupeKey: string;
    chatId: string;
    payload: OutboxPayload;
    statisticsTraffic?: StatisticsTraffic | undefined;
    deliveryClass?: OutboxDeliveryClass | undefined;
  }): Promise<string> {
    const deliveryClass = input.deliveryClass ?? OutboxDeliveryClass.BACKGROUND;
    const traffic = input.statisticsTraffic ?? statisticsOrigin();
    const payload = { ...withQueuedSendOrigin(input.payload), ...(traffic && traffic !== 'production' ? { statisticsTraffic: traffic } : {}) };
    const row = await this.db.outboxMessage.upsert({
      where: { dedupeKey: input.dedupeKey },
      create: {
        runtimeBindingId: this.runtimeBindingId,
        dedupeKey: input.dedupeKey,
        chatId: input.chatId,
        payloadJson: payload as unknown as Prisma.InputJsonValue,
        ...(input.payload.kind === 'operator-message' ? {operatorPrincipalId:input.payload.operatorPrincipalId} : {}),
        deliveryClass,
        status: OutboxStatus.PENDING
      },
      update: {}
    }).catch(async (error:unknown)=>{
      // Prisma can race on an empty-update upsert. Recover the winning intent
      // before comparing its immutable content and waking its delivery.
      if(input.payload.kind==='operator-message' && input.payload.content.kind==='native-form-response' &&
        (error as {code?:string})?.code==='P2002') {
        const winner=await this.db.outboxMessage.findUnique({where:{dedupeKey:input.dedupeKey}});
        if(winner) return winner;
      }
      throw error;
    });
    if(input.payload.kind === 'operator-message' && (row.chatId !== input.chatId || !operatorPayloadMatches(row.payloadJson, input.payload))) {
      throw Object.assign(new Error('The send request ID was already used for different content.'),{statusCode:409});
    }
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

    const operator = readOutboxPayload(row);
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
        ...(operator.kind === 'operator-message' ? { operatorRetrySafe: false } : {}),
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
      const receipt = await this.deliver(row, transport);
      if (isCrewHandoff(receipt)) return this.recordCrewHandoff(row, receipt, claimedAttempts);
      const sentAt = this.now();
      const markSent = (db: Prisma.TransactionClient) => db.outboxMessage.update({
        where: { id: row.id },
        data: {
          status: OutboxStatus.SENT,
          ...(receipt?.messageId ? { providerMessageId:receipt.messageId } : {}),
          sentAt,
          nextAttemptAt: null,
          lastError: null
        }
      });
      const payload = readOutboxPayload(row);
      if (payload.kind === 'operator-message' && payload.content.kind === 'sticker' && row.operatorPrincipalId) {
        const { attachmentId } = payload.content;
        const operatorPrincipalId = row.operatorPrincipalId;
        try {
          await this.db.$transaction(async tx => {
            await retainRecentComposerSticker(tx, row.runtimeBindingId, operatorPrincipalId, attachmentId, sentAt);
            await markSent(tx);
          });
        } catch {
          // A recent-list error after provider acceptance must not make the message eligible for resending.
          await markSent(this.db);
          await this.audit.record({
            action: 'operator_console.recent_sticker.retention_failed',
            targetJson: { runtimeBindingId: row.runtimeBindingId, outboxId: row.id },
          }).catch(() => undefined);
        }
      } else {
        await markSent(this.db);
      }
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
      return result;
    } catch (error) {
      if (isPrivateMessageHeldError(error)) {
        return this.holdForPrivateMessageSafety(row, error, selectedAt);
      }
      const failedAt = this.now();
      const errorMessage = error instanceof Error ? error.message : String(error);
      // Manual sends require inspection after any ambiguous failure before an explicit retry. A group that no longer
      // exists (12-04: the daemon now says so, and that nothing was sent) never takes the message: no retries, each of
      // which would read the group again against the account's human-pace budget.
      const exhausted = error instanceof IneligiblePrivateDelivery || isTransportGroupNotFoundError(error)
        || claimedAttempts >= MAX_OUTBOX_ATTEMPTS || operator.kind === 'operator-message';
      const nextAttemptAt = exhausted
        ? undefined
        : new Date(failedAt.getTime() + OUTBOX_RETRY_DELAY_MS);
      await this.db.outboxMessage.update({
        where: { id: row.id },
        data: {
          status: exhausted ? OutboxStatus.FAILED : OutboxStatus.RETRYING,
          nextAttemptAt: nextAttemptAt ?? null,
          lastError: errorMessage,
          ...(operator.kind === 'operator-message' ? { operatorRetrySafe: mayRetryOperatorSend(operator.content, error) } : {})
        }
      });
      if(exhausted && readOutboxPayload(row).kind === 'operator-message')await this.audit.record({
        action:'operator_console.message.failed',
        targetJson:{runtimeBindingId:row.runtimeBindingId,chatId:row.chatId,outboxId:row.id},
        metadataJson:{error:'The manual send failed or its delivery could not be confirmed. Inspect the conversation before sending again.'}
      }).catch(()=>undefined);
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

  /**
   * The account's private message safety held this message: nothing was sent. Give back the attempt the
   * claim took, wait until the hold ends, and keep the chat's later messages behind it so their order holds.
   */
  private async holdForPrivateMessageSafety(
    row: { id: string; dedupeKey: string; chatId: string; attempts: number; createdAt: Date; deliveryClass: OutboxDeliveryClass; lastError: string | null; payloadJson: OutboxMessage['payloadJson'] },
    held: PrivateMessageHeldError,
    selectedAt: Date
  ): Promise<OutboxDeliveryTurnResult> {
    const retryAt = new Date(Math.max(held.retryAt.getTime(), selectedAt.getTime() + 1_000));
    const expired = await this.expireHeldPastDeadline(row, held, retryAt);
    if (expired) return expired;
    await this.db.outboxMessage.update({
      where: { id: row.id },
      data: { status: OutboxStatus.RETRYING, attempts: row.attempts, nextAttemptAt: retryAt, lastError: held.message }
    });
    await this.db.outboxMessage.updateMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId: row.chatId,
        id: { not: row.id },
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] },
        createdAt: { gte: row.createdAt },
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lt: retryAt } }]
      },
      data: { status: OutboxStatus.RETRYING, nextAttemptAt: retryAt }
    });
    const group = held.audience === 'group';
    if (!row.lastError?.startsWith(group ? 'Group message held' : 'Private message held')) {
      await this.audit.record({
        action: group ? 'outbox.group_message_held' : 'outbox.private_message_held',
        targetJson: { outboxId: row.id, chatId: row.chatId },
        metadataJson: { reason: held.reason, audience: held.audience, retryAt: retryAt.toISOString() }
      }).catch(() => undefined);
    }
    return {
      kind: 'retry-scheduled',
      outboxId: row.id,
      deliveryClass: row.deliveryClass,
      attempts: row.attempts,
      dwellMs: Math.max(0, selectedAt.getTime() - row.createdAt.getTime()),
      nextAttemptAt: retryAt,
      error: held.message
    };
  }

  /**
   * A held private message whose `deliverBy` passes before the hold ends is no longer worth sending:
   * it goes to its fallback group as a mention of the person (if the sender gave one), or is dropped.
   * Either way it is audited and leaves the private queue, so a burst never arrives days late.
   */
  private async expireHeldPastDeadline(
    row: { id: string; dedupeKey: string; chatId: string; attempts: number; createdAt: Date; deliveryClass: OutboxDeliveryClass; payloadJson: OutboxMessage['payloadJson'] },
    held: PrivateMessageHeldError,
    retryAt: Date
  ): Promise<OutboxDeliveryTurnResult | undefined> {
    const payload = readOutboxPayload(row);
    if (payload.kind !== 'text' || !payload.deliverBy) return undefined;
    const deadline = new Date(payload.deliverBy);
    if (Number.isNaN(deadline.getTime()) || retryAt <= deadline) return undefined;
    const fallback = normalizePrivateDeliveryFallback(payload.privateDeliveryFallback);
    if (fallback) {
      await this.enqueue({
        dedupeKey: `${row.dedupeKey}:deliver-by-fallback`,
        chatId: fallback.chatId,
        statisticsTraffic: inheritedTraffic(row.payloadJson),
        deliveryClass: row.deliveryClass,
        payload: {
          kind: 'text',
          text: formatPrivateDeliveryFallbackText(payload.text, fallback.mentionedWids),
          mentionedWids: fallback.mentionedWids,
          ...(fallback.quotePolicy ? { quotePolicy: fallback.quotePolicy } : {}),
          ...(fallback.quotedMessageId ? { quotedMessageId: fallback.quotedMessageId } : {}),
          ...(payload.origin ? { origin: payload.origin } : {})
        }
      });
    }
    const error = fallback
      ? 'Private message passed its deliver-by time while held; posted in the group as a mention instead.'
      : 'Private message passed its deliver-by time while held; dropped.';
    await this.db.outboxMessage.update({ where: { id: row.id }, data: { status: OutboxStatus.FAILED, nextAttemptAt: null, lastError: error } });
    if (!fallback && payload.deliveryGuard && held.audience !== 'group')
      await this.privateDeadlineMissed?.(payload.deliveryGuard.unitId, row.id, deadline).catch(() => undefined);
    await this.audit.record({
      action: 'outbox.private_message_expired',
      targetJson: { outboxId: row.id, chatId: row.chatId },
      metadataJson: { deliverBy: deadline.toISOString(), heldUntil: retryAt.toISOString(), reason: held.reason, audience: held.audience,
        ...(fallback ? { fellBackTo: fallback.chatId } : {}) }
    }).catch(() => undefined);
    return { kind: 'failed', outboxId: row.id, deliveryClass: row.deliveryClass, attempts: row.attempts,
      dwellMs: Math.max(0, this.now().getTime() - row.createdAt.getTime()), error };
  }

  /** The employer handed this message to a crew worker: it is done here, and the worker's row carries it on. */
  private async recordCrewHandoff(row: OutboxMessage, receipt: CrewHandoffReceipt, attempts: number): Promise<OutboxDeliveryTurnResult> {
    const route = receipt[CREW_HANDOFF];
    const sentAt = this.now();
    await this.db.outboxMessage.update({ where: { id: row.id },
      data: { status: OutboxStatus.SENT, sentAt, nextAttemptAt: null, lastError: `${CREW_HANDOFF_NOTE}${route.workerBindingId}` } });
    await this.audit.record({ action: 'outbox.crew_handoff', targetJson: { outboxId: row.id, chatId: row.chatId },
      metadataJson: { workerBindingId: route.workerBindingId, workerOutboxId: route.outboxId } }).catch(() => undefined);
    return { kind: 'sent', outboxId: row.id, deliveryClass: row.deliveryClass, attempts, createdAt: row.createdAt, sentAt,
      dwellMs: Math.max(0, sentAt.getTime() - row.createdAt.getTime()) };
  }

  async retryOutboxMessage(input: { id: string; actorIdentityId?: string | undefined; requireSafeOperatorRetry?: boolean }): Promise<OutboxRetryResult> {
    const row = await this.db.outboxMessage.findUnique({
      where: { id: input.id }
    });
    if (!row) {
      return { kind: 'not-found', id: input.id };
    }

    if (input.requireSafeOperatorRetry && row.status === OutboxStatus.FAILED && !row.operatorRetrySafe) {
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
        status: OutboxStatus.FAILED,
        ...(input.requireSafeOperatorRetry ? { operatorRetrySafe: true, attempts: row.attempts } : {})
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
      if (!current || input.requireSafeOperatorRetry && current.status === OutboxStatus.FAILED) {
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

  private async deliver(row: OutboxMessage, transport: TransportAdapter): Promise<OutboundSendResult | CrewHandoffReceipt | void> {
    const payload = readOutboxPayload(row);
    // Pace gate tiers (user 12-09): a reply to a command or a flow goes ahead of background messages and may use the reserve.
    const tier = row.deliveryClass === OutboxDeliveryClass.INTERACTIVE ? 'interactive' : 'background';
    return runWithPaceTier(tier, () => withBotSendOrigin(outboxSendOrigin(payload), () => this.deliverPayload(row, payload, transport)));
  }

  private async deliverPayload(row: OutboxMessage, payload: OutboxPayload, transport: TransportAdapter): Promise<OutboundSendResult | CrewHandoffReceipt | void> {
    if (payload.kind === 'text' && payload.continuationOfferId) {
      const { continuationOfferId } = payload;
      if (!await this.allowContinuationOffer?.(continuationOfferId, row.chatId)) {
        throw new IneligiblePrivateDelivery('The continuation invitation is no longer available.');
      }
      return transport.sendText(row.chatId, payload.text, {
        requiredRemoteChatId: row.chatId,
        idempotencyKey: 'flow-continuation/' + continuationOfferId
      });
    }
    if (payload.kind === 'text' && payload.deliveryGuard) {
      if (!this.allowPluginDelivery) throw new Error('Private delivery check unavailable.');
      if (row.chatId.endsWith('@g.us') || payload.privateDeliveryFallback || !await this.allowPluginDelivery(payload.deliveryGuard, row.chatId)) {
        throw new IneligiblePrivateDelivery('Member is no longer eligible for this private delivery.');
      }
    }
    if (payload.kind === 'operator-message') {
      const content = payload.content;
      const options = {
        idempotencyKey: `console:${row.runtimeBindingId}:${payload.requestId}`,
        ...('quotedMessageId' in content && content.quotedMessageId ? {
          quotedMessageId: content.quotedMessageId,
          quotePolicy: requiredQuotePolicy(content.quotedMessageId, content.quotedChatId ?? row.chatId)
        } : {})
      };
      if (content.kind === 'text') return transport.sendText(row.chatId, content.text, {...options,mentionedWids:content.mentionedWids,mentionAll:content.mentionAll,
        ...(content.urlPreview ? { urlPreview: content.urlPreview } : {})});
      if(content.kind==='album') {
        const send=transport.sendNativeAlbumPart?.bind(transport);
        if(!send) throw new Error('Album sending is unavailable.');
        const records=await this.db.operatorConsoleAttachment.findMany({where:{runtimeBindingId:row.runtimeBindingId,id:{in:content.attachmentIds},expiresAt:{gt:new Date()}}});
        const files=content.attachmentIds.map(id=>{
          const file=records.find(item=>item.id===id);
          if(!file || file.sizeBytes>8*1024*1024 || !['image/jpeg','image/png','video/mp4'].includes(file.mimeType))throw new Error('Album media is unavailable.');
          return file;
        });
        // Validate every member before publishing the parent. Reread one item at a time to bound memory.
        const read=async(file:typeof files[number])=>{
          const bytes=await readFile(file.path);
          if(bytes.length!==file.sizeBytes || createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw new Error('Album attachment content changed.');
          return bytes;
        };
        for(const file of files)await read(file);
        const part=async(key:string,identity:unknown,run:()=>Promise<OutboundSendResult>)=>{
          const saved=await executeNativeOnce(this.db,row.runtimeBindingId,payload.requestId+'/album/'+key,{chatId:row.chatId,identity},async()=>{
            const receipt=await run();
            if(!receipt.messageId)throw new Error('The album part needs reconciliation.');
            return {messageId:receipt.messageId};
          },result=>({messageId:(result as {messageId:string}).messageId})) as {result?:{messageId:string}};
          if(!saved.result?.messageId)throw new Error('The album part needs reconciliation.');
          return saved.result;
        };
        const videos=files.filter(f=>f.mimeType==='video/mp4').length;
        const quote = options.quotePolicy ? { quotedMessageId: options.quotedMessageId, quotePolicy: options.quotePolicy } : undefined;
        const parent = await part('parent', quote ? { attachmentIds: content.attachmentIds, quote } : content.attachmentIds,
          () => send(row.chatId, payload.requestId, { kind: 'parent', images: files.length - videos, videos, ...quote }));
        for (const [index, file] of files.entries()) {
          const caption = content.itemCaptions?.[index];
          const identity = caption && Object.keys(caption).length ? { sha256: file.sha256, ...caption } : file.sha256;
          await part(String(index), identity, async () => send(row.chatId, payload.requestId, {
            kind: 'item', index, filename: file.filename, mimeType: file.mimeType, buffer: await read(file), ...caption
          }));
        }
        return parent;
      }
      if(content.kind==='native-web-message') {
        const send = transport.sendNativeWebMessage?.bind(transport);
        if (!send) throw new Error('The Web provider is unavailable for this message.');
        const saved = await executeNativeOnce(this.db, row.runtimeBindingId, payload.requestId + '/web-message',
          {chatId:row.chatId,operation:content.operation}, async () => {
            const receipt = await send(row.chatId,content.operation);
            if (!receipt.messageId) throw new Error('The Web operation needs reconciliation.');
            return {messageId:receipt.messageId};
          }, result => ({messageId:(result as {messageId:string}).messageId})) as {result?:OutboundSendResult};
        if (!saved.result?.messageId) throw new Error('The Web operation needs reconciliation.');
        return saved.result;
      }
      if (content.kind === 'native-form-response') {
        if (!transport.sendNativePrompt) throw new Error('Form replies are unavailable on this account.');
        const parent = await readFormParent(this.db,row.runtimeBindingId,row.chatId,content.parentMessageId);
        return transport.sendNativePrompt(row.chatId,{kind:'inline-form-response',...parent,answers:content.answers},options.idempotencyKey);
      }
      if(content.kind==='native-prompt') {
        if(!transport.sendNativePrompt) throw new Error('Native prompts are unavailable on this account.');
        return transport.sendNativePrompt(row.chatId,content.prompt,options.idempotencyKey);
      }
      if (content.kind === 'event') {
        return (await transport.sendScheduledEvent(row.chatId, {
          title: content.title, description: content.description, location: content.location,
          startsAt: new Date(content.startsAt), endsAt: content.endsAt ? new Date(content.endsAt) : undefined,
          timezone: content.timezone,
          ...(content.call && content.call !== 'none' ? { call: content.call } : {}),
        }, options.idempotencyKey)) ?? undefined;
      }
      if (content.kind === 'poll') return transport.sendPoll(row.chatId,content.question,content.options,{...options,...(content.allowMultipleAnswers !== undefined ? {allowMultipleAnswers:content.allowMultipleAnswers} : {})});
      if (content.kind === 'location' || content.kind === 'contacts') {
        if(!transport.operateChat) throw new Error('The linked providers do not support this message type.');
        const operation = { ...content,
          idempotencyKey: options.idempotencyKey,
          ...(options.quotePolicy ? { quoteRequired: true } : {}) };
        const result = await transport.operateChat(row.chatId,operation) as {providerMessageId?:string};
        return result.providerMessageId ? {messageId:result.providerMessageId} : {};
      }
      if(content.kind === 'sticker-pack') {
        if(!transport.sendStickerPack)throw new Error('Sticker packs are unavailable.');
        const stickers=[];
        for(const id of content.attachmentIds) {
          const stored=await this.db.operatorConsoleAttachment.findFirst({where:{id,runtimeBindingId:row.runtimeBindingId}});
          if(!stored)throw new Error('A sticker attachment expired.');
          const buffer=await readFile(stored.path);
          if(createHash('sha256').update(buffer).digest('hex') !== stored.sha256)throw new Error('Sticker attachment content changed.');
          stickers.push({file:{filename:stored.filename,mimeType:stored.mimeType,buffer}});
        }
        return transport.sendStickerPack(row.chatId,{id:payload.requestId,name:content.name,stickers},options);
      }
      const attachment = await this.db.operatorConsoleAttachment.findFirst({where:{id:content.attachmentId,runtimeBindingId:row.runtimeBindingId}});
      if(!attachment) throw new Error('The attachment expired. Attach it again before sending.');
      const buffer = await readFile(attachment.path);
      if(createHash('sha256').update(buffer).digest('hex') !== attachment.sha256) throw new Error('Attachment content changed.');
      const file = {filename:attachment.filename,mimeType:attachment.mimeType,buffer};
      const caption = {
        caption: content.caption,
        ...(content.mentionedWids === undefined ? {} : { mentionedWids: content.mentionedWids }),
        ...(content.mentionAll === undefined ? {} : { mentionAll: content.mentionAll })
      };
      if(content.kind === 'document') return transport.sendDocument(row.chatId,file,{...options,...caption});
      return transport.sendMedia(row.chatId,file,{...options,...caption,sticker:content.kind === 'sticker',voice:content.voice,gif:content.gif,viewOnce:content.viewOnce});
    }
    if (payload.kind === 'text') {
      // Worker bots: a crew-reserved send already counted against this binding's limits; otherwise the employer
      // may hand an eligible background private text to a worker whose limits allow it now (guard checked above).
      let reserved = isFreshCrewReservation(payload.crewReservation, row.runtimeBindingId, this.now());
      if (!reserved && !payload.crewReservation && this.crewRoute && CrewPrivateDelivery.eligible(row, payload)) {
        const route = await this.crewRoute(row, payload as unknown as Record<string, unknown>);
        if (route?.kind === 'worker') return { [CREW_HANDOFF]: route };
        reserved = route?.kind === 'employer';
      }
      return transport.sendText(row.chatId, payload.text, {
        ...(reserved ? crewReservedPrivateSend() : {}),
        ...(payload.messageSlot ? { messageSlot: payload.messageSlot } : {}),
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
    }
    if (payload.kind === 'poll') {
      return transport.sendPoll(row.chatId, payload.question, payload.options, {
        ...(payload.allowMultipleAnswers !== undefined ? { allowMultipleAnswers: payload.allowMultipleAnswers } : {})
      });
    }
    return (await transport.sendScheduledEvent(row.chatId, deserializeScheduledEvent(payload.event))) ?? undefined;
  }

  private recordSuccessfulClass(deliveryClass: OutboxDeliveryClass): void {
    this.consecutiveInteractiveSends = deliveryClass === OutboxDeliveryClass.INTERACTIVE
      ? Math.min(INTERACTIVE_FAIRNESS_BURST, this.consecutiveInteractiveSends + 1)
      : 0;
  }
}

const CREW_HANDOFF: unique symbol = Symbol('wabp.outbox.crew-handoff');
/** lastError of an employer row handed to a crew worker; privateDeliveryStatus follows it to the worker's row. */
export const CREW_HANDOFF_NOTE = 'Handed to crew worker ';
const CREW_RESERVATION_FRESH_MS = 5 * 60_000;
type CrewHandoffReceipt = { [CREW_HANDOFF]: Extract<CrewRoute, { kind: 'worker' }> };

function isCrewHandoff(value: unknown): value is CrewHandoffReceipt {
  return typeof value === 'object' && value !== null && CREW_HANDOFF in value;
}

/** Only the binding the employer reserved may skip admission, and only soon after the reservation. */
function isFreshCrewReservation(marker: CrewReservationMarker | undefined, runtimeBindingId: string, now: Date): boolean {
  if (!marker || marker.bindingId !== runtimeBindingId) return false;
  const at = Date.parse(marker.reservedAt);
  return Number.isFinite(at) && now.getTime() - at >= 0 && now.getTime() - at <= CREW_RESERVATION_FRESH_MS;
}

function readOutboxPayload(row: Pick<OutboxMessage, 'payloadJson'>): OutboxPayload {
  return row.payloadJson as OutboxPayload;
}

/** Keeps the queuing context's origin with the row; the delivery worker runs outside that context. */
function withQueuedSendOrigin(payload: OutboxPayload): OutboxPayload {
  if (payload.kind === 'operator-message' || payload.origin) {
    return payload;
  }
  const origin = currentBotSendOrigin();
  return origin ? { ...payload, origin } : payload;
}

export function outboxSendOrigin(payload: OutboxPayload): BotSendOrigin | undefined {
  if (payload.kind === 'operator-message') {
    return { kind: 'operator' };
  }
  return parseBotSendOrigin(payload.origin)
    ?? (payload.kind === 'text' && payload.deliveryGuard ? botSendOriginForPlugin(payload.deliveryGuard.pluginId) : undefined);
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

export function mayRetryOperatorSend(content: OperatorContent, error: unknown): boolean {
  if (!isDefinitelyNotSentTransportError(error)) return false;
  switch (content.kind) {
    case 'text': return splitTemplateTransportText(content.text).length === 1;
    case 'media': case 'document': case 'sticker': case 'poll': case 'event': case 'location': case 'contacts':
      return true;
    default: return false;
  }
}

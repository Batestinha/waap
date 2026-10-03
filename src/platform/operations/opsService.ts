import { OutboxStatus, type OutboxMessage, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { redactAuditValue } from '../audit/redaction';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../tenancy/accountTenant';

export const OUTBOX_STATUS_VALUES = Object.values(OutboxStatus) as readonly OutboxStatus[];

export interface OutboxStatusRecord {
  id: string;
  chatId: string;
  groupDisplayName?: string | undefined;
  status: OutboxStatus;
  attempts: number;
  createdAt: Date;
  sentAt?: Date | null | undefined;
  payload: OutboxPayloadSummary;
  lastError?: string | null | undefined;
}

export interface OutboxPayloadSummary {
  kind: string;
  textLength?: number | undefined;
  questionLength?: number | undefined;
  optionsCount?: number | undefined;
  eventTitleLength?: number | undefined;
  startsAt?: string | undefined;
}

export class OpsService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {}

  async listOutbox(input: {
    status?: OutboxStatus | undefined;
    limit: number;
  }): Promise<OutboxStatusRecord[]> {
    const rows = await this.db.outboxMessage.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        ...(input.status ? { status: input.status } : {})
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: input.limit
    });
    return this.withGroupNames(rows);
  }

  async getOutbox(outboxId: string): Promise<OutboxStatusRecord | null> {
    const outboxModel = this.db.outboxMessage as PrismaClient['outboxMessage'] & {
      findFirst?: PrismaClient['outboxMessage']['findFirst'];
    };
    const row = outboxModel.findFirst
      ? await outboxModel.findFirst({ where: { id: outboxId, runtimeBindingId: this.runtimeBindingId } })
      : await this.db.outboxMessage.findUnique({ where: { id: outboxId } });
    if (!row) {
      return null;
    }
    if (row.runtimeBindingId !== this.runtimeBindingId) {
      return null;
    }
    const [record] = await this.withGroupNames([row]);
    return record ?? null;
  }

  private async withGroupNames(rows: OutboxMessage[]): Promise<OutboxStatusRecord[]> {
    if (rows.length === 0) {
      return [];
    }

    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId: { in: rows.map((row) => row.chatId) }
      },
      select: {
        chatId: true,
        displayName: true
      }
    });
    const namesByChatId = new Map(groups.map((group) => [group.chatId, group.displayName ?? undefined]));

    return rows.map((row) => ({
      id: row.id,
      chatId: row.chatId,
      ...(namesByChatId.get(row.chatId) ? { groupDisplayName: namesByChatId.get(row.chatId) } : {}),
      status: row.status,
      attempts: row.attempts,
      createdAt: row.createdAt,
      sentAt: row.sentAt,
      payload: summarizeOutboxPayload(row.payloadJson),
      ...(row.lastError ? { lastError: sanitizeError(row.lastError) } : {})
    }));
  }
}

export function parseOutboxStatus(value: string | undefined): OutboxStatus | null {
  if (!value) {
    return null;
  }
  const normalized = value.trim().toUpperCase();
  return OUTBOX_STATUS_VALUES.find((status) => status === normalized) ?? null;
}

export function formatOutboxTarget(record: Pick<OutboxStatusRecord, 'chatId' | 'groupDisplayName'>): string {
  return record.groupDisplayName ? `${record.groupDisplayName}(${record.chatId})` : record.chatId;
}

function summarizeOutboxPayload(payload: unknown): OutboxPayloadSummary {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { kind: 'unknown' };
  }

  const value = payload as Record<string, unknown>;
  const kind = typeof value.kind === 'string' ? value.kind : 'unknown';
  if (kind === 'text') {
    return {
      kind,
      ...(typeof value.text === 'string' ? { textLength: value.text.length } : {})
    };
  }
  if (kind === 'poll') {
    return {
      kind,
      ...(typeof value.question === 'string' ? { questionLength: value.question.length } : {}),
      ...(Array.isArray(value.options) ? { optionsCount: value.options.length } : {})
    };
  }
  if (kind === 'scheduled-event') {
    const event = value.event && typeof value.event === 'object' && !Array.isArray(value.event)
      ? value.event as Record<string, unknown>
      : {};
    return {
      kind,
      ...(typeof event.title === 'string' ? { eventTitleLength: event.title.length } : {}),
      ...(typeof event.startsAt === 'string' ? { startsAt: event.startsAt } : {})
    };
  }

  return { kind };
}

function sanitizeError(value: string): string {
  const sanitized = redactAuditValue(value);
  const text = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized);
  return text.length <= 160 ? text : `${text.slice(0, 159)}…`;
}

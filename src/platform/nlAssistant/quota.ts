import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { AssistantConfig, AssistantQuotaConfig } from './config';
import type { AssistantPlane } from './context';
import type { TranslateFn } from '../i18n';
import { ensureRuntimeBinding, resolveWhatsAppAccountId, resolveRuntimeBindingId } from '../tenancy/accountTenant';
import type { AssistantAuditRecord, AssistantChatSurface, AssistantInvocationKind, AssistantThreadRole } from './audit';

const globalScopeKey = '__global__';

export type AssistantQuotaPeriodKind = 'day' | 'month';
export type AssistantQuotaDimensionKind = 'account-day' | 'account-month' | 'scope-day';

export interface AssistantQuotaDimension {
  kind: AssistantQuotaDimensionKind;
  scopeId: string | null;
  periodKind: AssistantQuotaPeriodKind;
  periodKey: string;
  limit: number;
  retryAfter: string;
}

export interface AssistantQuotaUsageRecord extends AssistantQuotaDimension {
  requestCount: number;
}

export interface AssistantQuotaObservation extends AssistantQuotaUsageRecord {
  label: string;
}

export interface AssistantQuotaReservationInput {
  quotaKey: string;
  actorIdentityId: string;
  scopeId: string;
  provider: string;
  quota: AssistantQuotaConfig;
  /** Additional limits reserved atomically for this dispatch. */
  additionalQuotas?: Array<{ key: string; config: AssistantQuotaConfig }> | undefined;
  now: Date;
}

export type AssistantQuotaReservation =
  | {
      kind: 'allowed';
      identityId: string;
      records: AssistantQuotaUsageRecord[];
      overLimit: AssistantQuotaObservation[];
    }
  | {
      kind: 'blocked';
      identityId: string;
      blocked: AssistantQuotaObservation;
    };

export interface AssistantQuotaStore {
  reserve(input: AssistantQuotaReservationInput): Promise<AssistantQuotaReservation>;
}

export type AssistantQuotaCheckResult =
  | { kind: 'bypass'; reason: 'deterministic-provider' | 'quota-disabled' }
  | {
      kind: 'allowed';
      identityId: string;
      records: AssistantQuotaUsageRecord[];
      overLimit: AssistantQuotaObservation[];
      auditRecords: AssistantAuditRecord[];
    }
  | {
      kind: 'blocked';
      identityId: string;
      blocked: AssistantQuotaObservation;
      text: string;
      auditRecords: AssistantAuditRecord[];
    };

export class PrismaAssistantQuotaStore implements AssistantQuotaStore {
  private readonly fallbackWhatsAppAccountId: string;
  private readonly runtimeBindingId: string;

  constructor(
    private readonly db: PrismaClient = prisma,
    whatsAppAccountId?: string | undefined,
    runtimeBindingId?: string | undefined
  ) {
    this.fallbackWhatsAppAccountId = resolveWhatsAppAccountId(whatsAppAccountId);
    this.runtimeBindingId = resolveRuntimeBindingId(runtimeBindingId, this.fallbackWhatsAppAccountId) || this.fallbackWhatsAppAccountId;
  }

  async reserve(input: AssistantQuotaReservationInput): Promise<AssistantQuotaReservation> {
    const whatsAppAccountId = await this.resolveQuotaWhatsAppAccountId(input.scopeId);
    await ensureRuntimeBinding(this.db, this.runtimeBindingId, undefined, whatsAppAccountId);
    const actorIdentityId = requiredIdentityId(input.actorIdentityId);
    const dimensions = assistantQuotaDimensions(input.scopeId, input.quota, input.now);

    if (input.quota.mode === 'audit') {
      const records = await this.db.$transaction(async (tx) =>
        Promise.all(dimensions.map((dimension) => incrementUsage(tx, {
          pluginId: input.quotaKey,
          runtimeBindingId: this.runtimeBindingId,
          identityId: actorIdentityId,
          provider: input.provider,
          dimension
        })))
      );
      return {
        kind: 'allowed',
        identityId: actorIdentityId,
        records,
        overLimit: records
          .filter((record) => record.requestCount > record.limit)
          .map(toObservation)
      };
    }

    try {
      const records = await this.db.$transaction(async (tx) => {
        const reserved: AssistantQuotaUsageRecord[] = [];
        const limits = [{ key: input.quotaKey, config: input.quota }, ...(input.additionalQuotas ?? [])];
        for (const { key, config } of limits) for (const dimension of assistantQuotaDimensions(input.scopeId, config, input.now)) {
          reserved.push(await incrementUsage(tx, {
            pluginId: key,
            runtimeBindingId: this.runtimeBindingId,
            identityId: actorIdentityId,
            provider: input.provider,
            dimension,
            enforceLimit: true
          }));
        }
        return reserved;
      });
      return {
        kind: 'allowed',
        identityId: actorIdentityId,
        records,
        overLimit: []
      };
    } catch (error) {
      if (error instanceof AssistantQuotaBlockedError) {
        return {
          kind: 'blocked',
          identityId: actorIdentityId,
          blocked: error.observation
        };
      }
      throw error;
    }
  }

  private async resolveQuotaWhatsAppAccountId(scopeId: string): Promise<string> {
    const scope = await this.db.botProfile.findUnique({
      where: { id: scopeId },
      select: { whatsAppAccountId: true }
    });
    return scope?.whatsAppAccountId ?? this.fallbackWhatsAppAccountId;
  }
}

export async function checkAssistantQuota(input: {
  quotaKey: string;
  config: AssistantConfig;
  actorIdentityId: string;
  scopeId: string;
  invocation: AssistantInvocationKind;
  chatSurface: AssistantChatSurface;
  threadRole: AssistantThreadRole;
  plane?: AssistantPlane | undefined;
  translate?: TranslateFn | undefined;
  store?: AssistantQuotaStore | undefined;
  now?: Date | undefined;
}): Promise<AssistantQuotaCheckResult> {
  const provider = input.config.model.provider;
  if (provider === 'deterministic') {
    return { kind: 'bypass', reason: 'deterministic-provider' };
  }
  if (!input.config.quota.enabled) {
    return { kind: 'bypass', reason: 'quota-disabled' };
  }

  const store = input.store ?? new PrismaAssistantQuotaStore();
  const reservation = await store.reserve({
    actorIdentityId: input.actorIdentityId,
    scopeId: input.scopeId,
    quotaKey: input.quotaKey,
    provider,
    quota: input.config.quota,
    now: input.now ?? new Date()
  });

  if (reservation.kind === 'blocked') {
    return {
      kind: 'blocked',
      identityId: reservation.identityId,
      blocked: reservation.blocked,
      text: quotaBlockedText(provider, reservation.blocked, input.plane ?? 'platform_admin', input.translate),
      auditRecords: [quotaAuditRecord('assistant.quota.blocked', {
        quotaKey: input.quotaKey,
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: input.threadRole,
        provider,
        identityId: reservation.identityId,
        observation: reservation.blocked
      })]
    };
  }

  return {
    kind: 'allowed',
    identityId: reservation.identityId,
    records: reservation.records,
    overLimit: reservation.overLimit,
    auditRecords: [
      quotaAuditRecord('assistant.quota.recorded', {
        quotaKey: input.quotaKey,
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: input.threadRole,
        provider,
        identityId: reservation.identityId,
        records: reservation.records
      }),
      ...reservation.overLimit.map((observation) => quotaAuditRecord('assistant.quota.audit_over_limit', {
        quotaKey: input.quotaKey,
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: input.threadRole,
        provider,
        identityId: reservation.identityId,
        observation
      }))
    ]
  };
}

export function assistantQuotaDimensions(
  scopeId: string,
  quota: AssistantQuotaConfig,
  now: Date
): AssistantQuotaDimension[] {
  const dayKey = utcDayKey(now);
  const monthKey = utcMonthKey(now);
  const dimensions: AssistantQuotaDimension[] = [
    {
      kind: 'account-day',
      scopeId: null,
      periodKind: 'day',
      periodKey: dayKey,
      limit: quota.accountDailyLimit,
      retryAfter: nextUtcDayKey(now)
    },
    {
      kind: 'account-month',
      scopeId: null,
      periodKind: 'month',
      periodKey: monthKey,
      limit: quota.accountMonthlyLimit,
      retryAfter: nextUtcMonthKey(now)
    }
  ];

  if (quota.scopeDailyLimit !== null) {
    dimensions.push({
      kind: 'scope-day',
      scopeId,
      periodKind: 'day',
      periodKey: dayKey,
      limit: quota.scopeDailyLimit,
      retryAfter: nextUtcDayKey(now)
    });
  }

  return dimensions;
}

export function quotaBlockedText(
  provider: string,
  observation: AssistantQuotaObservation,
  plane: AssistantPlane = 'platform_admin',
  translate?: TranslateFn | undefined
): string {
  if (plane === 'managed_group') {
    return memberQuotaBlockedText(observation, translate);
  }
  const limitText = observation.limit === 0
    ? `No ${observation.label} requests are allowed`
    : `${capitalize(observation.label)} quota is ${observation.limit} request${observation.limit === 1 ? '' : 's'}`;
  return [
    'Assistant request quota reached.',
    `${limitText} for ${provider} during ${observation.periodKey}.`,
    `Try again on ${observation.retryAfter}.`
  ].join(' ');
}

function memberQuotaBlockedText(observation: AssistantQuotaObservation, translate?: TranslateFn | undefined): string {
  const limitText = memberQuotaLimitText(observation, translate);
  return translate
    ? translate('official.nl-assistant.quotaBlocked.member', {
        limitText,
        retryAfter: observation.retryAfter
      })
    : `Assistant request limit reached. ${limitText} Try again on ${observation.retryAfter}.`;
}

function memberQuotaLimitText(observation: AssistantQuotaObservation, translate?: TranslateFn | undefined): string {
  const suffix = observation.limit === 0 ? 'zero' : 'limit';
  const key = `official.nl-assistant.quotaBlocked.member.${memberQuotaKeySegment(observation.kind)}.${suffix}`;
  if (translate) {
    return translate(key, {
      limit: observation.limit,
      periodKey: observation.periodKey
    });
  }
  switch (observation.kind) {
    case 'account-day':
      return observation.limit === 0
        ? 'Your personal daily limit is not allowing new assistant requests right now.'
        : `Your personal daily limit has been reached (${observation.limit} per day).`;
    case 'account-month':
      return observation.limit === 0
        ? 'Your personal monthly limit is not allowing new assistant requests right now.'
        : `Your personal monthly limit has been reached (${observation.limit} per month).`;
    case 'scope-day':
      return observation.limit === 0
        ? "This group's shared daily limit is not allowing new assistant requests right now."
        : `This group's shared daily limit has been reached (${observation.limit} per day).`;
  }
}

function memberQuotaKeySegment(kind: AssistantQuotaDimensionKind): string {
  switch (kind) {
    case 'account-day':
      return 'accountDay';
    case 'account-month':
      return 'accountMonth';
    case 'scope-day':
      return 'scopeDay';
  }
}

function quotaAuditRecord(
  action: string,
  input: {
    quotaKey: string;
    invocation: AssistantInvocationKind;
    chatSurface: AssistantChatSurface;
    threadRole: AssistantThreadRole;
    provider: string;
    identityId: string;
    records?: AssistantQuotaUsageRecord[] | undefined;
    observation?: AssistantQuotaObservation | undefined;
  }
): AssistantAuditRecord {
  return {
    action,
    targetJson: {
      quotaKey: input.quotaKey,
      identityId: input.identityId,
      provider: input.provider
    },
    metadataJson: {
      invocation: input.invocation,
      chatSurface: input.chatSurface,
      threadRole: input.threadRole,
      ...(input.records ? { records: input.records.map(usageAuditRecord) } : {}),
      ...(input.observation ? { observation: usageAuditRecord(input.observation) } : {})
    }
  };
}

function usageAuditRecord(record: AssistantQuotaUsageRecord): Record<string, unknown> {
  return {
    kind: record.kind,
    scopeId: record.scopeId,
    periodKind: record.periodKind,
    periodKey: record.periodKey,
    limit: record.limit,
    requestCount: record.requestCount,
    retryAfter: record.retryAfter
  };
}

async function incrementUsage(
  tx: Prisma.TransactionClient,
  input: {
    pluginId: string;
    runtimeBindingId: string;
    identityId: string;
    provider: string;
    dimension: AssistantQuotaDimension;
    enforceLimit?: boolean | undefined;
  }
): Promise<AssistantQuotaUsageRecord> {
  if (input.enforceLimit && input.dimension.limit === 0) {
    throw new AssistantQuotaBlockedError(toObservation({
      ...input.dimension,
      requestCount: await currentUsageCount(tx, input)
    }));
  }

  const rows = input.enforceLimit
    ? await tx.$queryRaw<Array<{ requestCount: number }>>`
        INSERT INTO "PluginQuotaUsage" (
          "id",
          "runtimeBindingId",
          "pluginId",
          "identityId",
          "scopeId",
          "scopeKey",
          "provider",
          "periodKind",
          "periodKey",
          "requestCount",
          "createdAt",
          "updatedAt"
        )
        VALUES (
          ${randomUUID()},
          ${input.runtimeBindingId},
          ${input.pluginId},
          ${input.identityId},
          ${input.dimension.scopeId},
          ${scopeKey(input.dimension.scopeId)},
          ${input.provider},
          ${input.dimension.periodKind},
          ${input.dimension.periodKey},
          1,
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        )
        ON CONFLICT ("runtimeBindingId", "pluginId", "identityId", "scopeKey", "provider", "periodKind", "periodKey")
        DO UPDATE SET
          "requestCount" = "PluginQuotaUsage"."requestCount" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "PluginQuotaUsage"."requestCount" < ${input.dimension.limit}
        RETURNING "requestCount"
      `
    : await tx.$queryRaw<Array<{ requestCount: number }>>`
        INSERT INTO "PluginQuotaUsage" (
          "id",
          "runtimeBindingId",
          "pluginId",
          "identityId",
          "scopeId",
          "scopeKey",
          "provider",
          "periodKind",
          "periodKey",
          "requestCount",
          "createdAt",
          "updatedAt"
        )
        VALUES (
          ${randomUUID()},
          ${input.runtimeBindingId},
          ${input.pluginId},
          ${input.identityId},
          ${input.dimension.scopeId},
          ${scopeKey(input.dimension.scopeId)},
          ${input.provider},
          ${input.dimension.periodKind},
          ${input.dimension.periodKey},
          1,
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        )
        ON CONFLICT ("runtimeBindingId", "pluginId", "identityId", "scopeKey", "provider", "periodKind", "periodKey")
        DO UPDATE SET
          "requestCount" = "PluginQuotaUsage"."requestCount" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
        RETURNING "requestCount"
      `;

  const requestCount = rows[0]?.requestCount;
  if (requestCount === undefined) {
    throw new AssistantQuotaBlockedError(toObservation({
      ...input.dimension,
      requestCount: await currentUsageCount(tx, input)
    }));
  }
  return {
    ...input.dimension,
    requestCount
  };
}

async function currentUsageCount(
  tx: Prisma.TransactionClient,
  input: {
    pluginId: string;
    runtimeBindingId: string;
    identityId: string;
    provider: string;
    dimension: AssistantQuotaDimension;
  }
): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ requestCount: number }>>`
    SELECT "requestCount"
    FROM "PluginQuotaUsage"
    WHERE
      "pluginId" = ${input.pluginId} AND
      "runtimeBindingId" = ${input.runtimeBindingId} AND
      "identityId" = ${input.identityId} AND
      "scopeKey" = ${scopeKey(input.dimension.scopeId)} AND
      "provider" = ${input.provider} AND
      "periodKind" = ${input.dimension.periodKind} AND
      "periodKey" = ${input.dimension.periodKey}
    LIMIT 1
  `;
  return rows[0]?.requestCount ?? 0;
}

function toObservation(record: AssistantQuotaUsageRecord): AssistantQuotaObservation {
  return {
    ...record,
    label: quotaDimensionLabel(record.kind)
  };
}

function quotaDimensionLabel(kind: AssistantQuotaDimensionKind): string {
  switch (kind) {
    case 'account-day':
      return 'account daily';
    case 'account-month':
      return 'account monthly';
    case 'scope-day':
      return 'scope daily';
  }
}

function scopeKey(scopeId: string | null): string {
  return scopeId ?? globalScopeKey;
}

function requiredIdentityId(value: string): string {
  const identityId = value.trim();
  if (!identityId) {
    throw new Error('Assistant quota identity ID is required.');
  }
  return identityId;
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcMonthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function nextUtcDayKey(date: Date): string {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1))
    .toISOString()
    .slice(0, 10);
}

function nextUtcMonthKey(date: Date): string {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1))
    .toISOString()
    .slice(0, 10);
}

function capitalize(input: string): string {
  return `${input.slice(0, 1).toUpperCase()}${input.slice(1)}`;
}

class AssistantQuotaBlockedError extends Error {
  constructor(readonly observation: AssistantQuotaObservation) {
    super('Assistant quota exhausted');
  }
}

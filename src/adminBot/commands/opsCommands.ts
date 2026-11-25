import type { OutboxStatus } from '@prisma/client';
import type { TranslateFn } from '../../platform/i18n';
import type { CommandRouter } from '../router/commandRouter';
import type { ParsedCommand } from '../router/commandParser';
import { OutboxService, type OutboxRetryResult } from '../../platform/outbox/outboxService';
import { requireStableIdentityAddress } from '../../platform/identity/messageActor';
import {
  formatOutboxTarget,
  OpsService,
  OUTBOX_STATUS_VALUES,
  parseOutboxStatus,
  type OutboxStatusRecord
} from '../../platform/operations/opsService';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
const MAX_LINE_LENGTH = 320;

export function registerOpsCommands(router: CommandRouter, ops: OpsService, outbox: OutboxService): void {
  const readOnly = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    permission: 'ops.read',
    auditAction: 'ops.outbox.read',
    mutation: 'none' as const
  };

  router.register('ops', 'outbox', {
    ...readOnly,
    help: {
      familyKey: 'core.help.family.ops',
      familyOrder: 80,
      order: 10,
      usage: '/ops outbox [status] [limit]',
      descriptionKey: 'core.help.description.opsOutbox'
    }
  }, async ({ command, t }) => {
    const parsed = parseOutboxListArgs(command, t);
    if ('error' in parsed) {
      return { handled: true, text: parsed.error };
    }

    const rows = await ops.listOutbox(parsed);
    return {
      handled: true,
      text: rows.length > 0
        ? rows.map(formatOutboxRow).join('\n')
        : t('core.ops.noOutbox')
    };
  });

  router.register('ops', 'outbox-show', {
    ...readOnly,
    help: {
      familyKey: 'core.help.family.ops',
      familyOrder: 80,
      order: 20,
      usage: '/ops outbox-show outboxId',
      descriptionKey: 'core.help.description.opsOutboxShow'
    }
  }, async ({ command, t }) => {
    const outboxId = command.args[0];
    if (!outboxId) {
      return { handled: true, text: t('core.ops.usageOutboxShow'), messageSlot: { key: 'core.ops.usageOutboxShow' } };
    }

    const row = await ops.getOutbox(outboxId);
    if (!row) {
      return { handled: true, text: t('core.ops.outboxNotFound', { outboxId }), messageSlot: { key: 'core.ops.outboxNotFound' } };
    }

    return {
      handled: true,
      text: formatOutboxDetail(row)
    };
  });

  router.register('ops', 'outbox-retry', {
    ...readOnly,
    permission: 'ops.retry',
    auditAction: 'ops.outbox.retry',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.ops',
      familyOrder: 80,
      order: 30,
      usage: '/ops outbox-retry outboxId [CONFIRM]',
      descriptionKey: 'core.help.description.opsOutboxRetry'
    }
  }, async ({ command, actor, t }) => {
    const outboxId = command.args[0];
    const confirmed = command.args.slice(1).some((arg) => arg.toUpperCase() === 'CONFIRM');
    if (!outboxId) {
      return { handled: true, text: t('core.ops.usageOutboxRetry'), messageSlot: { key: 'core.ops.usageOutboxRetry' } };
    }

    const row = await ops.getOutbox(outboxId);
    if (!row) {
      return { handled: true, text: t('core.ops.outboxNotFound', { outboxId }), messageSlot: { key: 'core.ops.outboxNotFound' } };
    }

    if (row.status === 'FAILED' && !confirmed) {
      return {
        handled: true,
        text: formatOutboxRetryPreview(row, t)
      };
    }
    if (!actor) {
      throw new Error('Outbox retry requires an authoritative command actor.');
    }

    const result = await outbox.retryOutboxMessage({
      id: outboxId,
      actorIdentityId: requireStableIdentityAddress(actor).identityId
    });
    return {
      handled: true,
      text: formatOutboxRetryResult(result, row, t)
    };
  });
}

function parseOutboxListArgs(
  command: ParsedCommand,
  t: TranslateFn
): { status?: OutboxStatus | undefined; limit: number } | { error: string } {
  const [first, second] = command.args;
  let statusInput: string | undefined;
  let limitInput: string | undefined;

  if (first && /^\d+$/.test(first)) {
    limitInput = first;
  } else {
    statusInput = first;
    limitInput = second;
  }

  const status = statusInput ? parseOutboxStatus(statusInput) : null;
  if (statusInput && !status) {
    return {
      error: t('core.ops.invalidOutboxStatus', { statuses: OUTBOX_STATUS_VALUES.join('|') })
    };
  }

  const limit = parseLimit(limitInput, t);
  if (typeof limit === 'string') {
    return { error: limit };
  }

  return {
    ...(status ? { status } : {}),
    limit
  };
}

function parseLimit(value: string | undefined, t: TranslateFn): number | string {
  if (!value) {
    return DEFAULT_LIMIT;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
    return t('core.ops.invalidLimit', { max: MAX_LIMIT });
  }
  return parsed;
}

function formatOutboxRow(row: OutboxStatusRecord): string {
  const parts = [
    row.createdAt.toISOString(),
    `id=${row.id}`,
    `status=${row.status}`,
    `target=${formatOutboxTarget(row)}`,
    `kind=${row.payload.kind}`,
    row.payload.textLength !== undefined ? `textLength=${row.payload.textLength}` : undefined,
    row.payload.questionLength !== undefined ? `questionLength=${row.payload.questionLength}` : undefined,
    row.payload.optionsCount !== undefined ? `options=${row.payload.optionsCount}` : undefined,
    `attempts=${row.attempts}`,
    row.sentAt ? `sentAt=${row.sentAt.toISOString()}` : 'sentAt=not-sent',
    row.lastError ? `error=${row.lastError}` : undefined
  ].filter((entry): entry is string => Boolean(entry));

  return truncateInline(parts.join(' '), MAX_LINE_LENGTH);
}

function formatOutboxDetail(row: OutboxStatusRecord): string {
  return [
    `id=${row.id}`,
    `status=${row.status}`,
    `target=${formatOutboxTarget(row)}`,
    `kind=${row.payload.kind}`,
    row.payload.textLength !== undefined ? `textLength=${row.payload.textLength}` : undefined,
    row.payload.questionLength !== undefined ? `questionLength=${row.payload.questionLength}` : undefined,
    row.payload.optionsCount !== undefined ? `options=${row.payload.optionsCount}` : undefined,
    `attempts=${row.attempts}`,
    `createdAt=${row.createdAt.toISOString()}`,
    row.sentAt ? `sentAt=${row.sentAt.toISOString()}` : 'sentAt=not-sent',
    row.lastError ? `lastError=${row.lastError}` : undefined
  ].filter((entry): entry is string => Boolean(entry)).join('\n');
}

function formatOutboxRetryPreview(row: OutboxStatusRecord, t: TranslateFn): string {
  return [
    t('core.ops.retryPreviewHeader'),
    `id=${row.id}`,
    `status=${row.status}`,
    `target=${formatOutboxTarget(row)}`,
    `kind=${row.payload.kind}`,
    row.payload.textLength !== undefined ? `textLength=${row.payload.textLength}` : undefined,
    row.payload.questionLength !== undefined ? `questionLength=${row.payload.questionLength}` : undefined,
    row.payload.optionsCount !== undefined ? `options=${row.payload.optionsCount}` : undefined,
    `attempts=${row.attempts}`,
    `createdAt=${row.createdAt.toISOString()}`,
    row.sentAt ? `sentAt=${row.sentAt.toISOString()}` : 'sentAt=not-sent',
    row.lastError ? `lastError=${row.lastError}` : undefined,
    t('core.ops.retryPreviewConfirm', { outboxId: row.id })
  ].filter((entry): entry is string => Boolean(entry)).join('\n');
}

function formatOutboxRetryResult(result: OutboxRetryResult, row: OutboxStatusRecord, t: TranslateFn): string {
  switch (result.kind) {
    case 'not-found':
      return t('core.ops.outboxNotFound', { outboxId: result.id });
    case 'noop':
      switch (result.reason) {
        case 'already-pending':
          return t('core.ops.outboxRetryAlreadyPending', { outboxId: result.outboxId });
        case 'already-retrying':
          return t('core.ops.outboxRetryAlreadyRetrying', { outboxId: result.outboxId });
        case 'already-sent':
          return t('core.ops.outboxRetryAlreadySent', { outboxId: result.outboxId });
      }
    case 'updated':
      return t('core.ops.outboxRetryQueued', {
        outboxId: result.outboxId,
        previousStatus: result.previousStatus,
        newStatus: result.status,
        target: formatOutboxTarget(row)
      });
  }
}

function truncateInline(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

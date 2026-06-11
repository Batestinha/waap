import type { OutboxStatus } from '@prisma/client';
import type { TranslateFn } from '../i18n';
import type { CommandRouter } from '../../router/commandRouter';
import type { ParsedCommand } from '../../router/commandParser';
import {
  formatOutboxTarget,
  OpsService,
  OUTBOX_STATUS_VALUES,
  parseOutboxStatus,
  type OutboxStatusRecord
} from './opsService';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
const MAX_LINE_LENGTH = 320;

export function registerOpsCommands(router: CommandRouter, ops: OpsService): void {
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
      return { handled: true, text: t('core.ops.usageOutboxShow') };
    }

    const row = await ops.getOutbox(outboxId);
    if (!row) {
      return { handled: true, text: t('core.ops.outboxNotFound', { outboxId }) };
    }

    return {
      handled: true,
      text: formatOutboxDetail(row)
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

function truncateInline(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

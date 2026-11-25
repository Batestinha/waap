import type { TranslateFn } from '../../platform/i18n';
import { formatUserLabel } from '../../platform/identity/userLabel';
import type { CommandRouter } from '../router/commandRouter';
import type { ParsedCommand } from '../router/commandParser';
import type { AuditEventRecord, AuditService } from '../../platform/audit/auditService';
import { summarizeAuditValue } from '../../platform/audit/redaction';

const DEFAULT_AUDIT_LIMIT = 10;
const MAX_AUDIT_LIMIT = 25;
const DEFAULT_SEARCH_WINDOW_DAYS = 7;
const MAX_AUDIT_LINE_LENGTH = 320;
const MAX_AUDIT_DETAIL_LENGTH = 480;

export function registerAuditCommands(router: CommandRouter, audit: AuditService): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    permission: 'audit.read',
    auditAction: 'audit.read',
    mutation: 'none' as const
  };

  router.register('audit', 'recent', {
    ...admin,
    help: {
      familyKey: 'core.help.family.audit',
      familyOrder: 75,
      order: 10,
      usage: '/audit recent [action] [limit]',
      descriptionKey: 'core.help.description.auditRecent'
    }
  }, async ({ command, t }) => {
    const parsed = parseRecentArgs(command, t);
    if ('error' in parsed) {
      return { handled: true, text: parsed.error };
    }

    const rows = await audit.listRecentAuditEvents(parsed);
    return {
      handled: true,
      text: rows.length > 0
        ? rows.map(formatAuditRow).join('\n')
        : t('core.audit.none')
    };
  });

  router.register('audit', 'search', {
    ...admin,
    help: {
      familyKey: 'core.help.family.audit',
      familyOrder: 75,
      order: 20,
      usage: '/audit search action [since=YYYY-MM-DD] [until=YYYY-MM-DD] [actor=@user|wid] [target=value] [limit=N]',
      descriptionKey: 'core.help.description.auditSearch'
    }
  }, async ({ command, t }) => {
    const parsed = parseSearchArgs(command, t);
    if ('error' in parsed) {
      return { handled: true, text: parsed.error };
    }

    const rows = await audit.searchAuditEvents(parsed);
    return {
      handled: true,
      text: rows.length > 0
        ? rows.map(formatAuditRow).join('\n')
        : t('core.audit.none')
    };
  });

  router.register('audit', 'show', {
    ...admin,
    help: {
      familyKey: 'core.help.family.audit',
      familyOrder: 75,
      order: 30,
      usage: '/audit show auditId',
      descriptionKey: 'core.help.description.auditShow'
    }
  }, async ({ command, t }) => {
    const auditId = command.args[0];
    if (!auditId) {
      return { handled: true, text: t('core.audit.usageShow'), messageSlot: { key: 'core.audit.usageShow' } };
    }

    const row = await audit.getAuditEvent(auditId);
    if (!row) {
      return { handled: true, text: t('core.audit.notFound', { auditId }), messageSlot: { key: 'core.audit.notFound' } };
    }

    return {
      handled: true,
      text: formatAuditDetail(row, t)
    };
  });
}

function parseRecentArgs(command: ParsedCommand, t: TranslateFn):
  | { action?: string | undefined; limit: number }
  | { error: string } {
  const [first, second] = command.args;
  let action: string | undefined;
  let limitInput: string | undefined;

  if (first && /^\d+$/.test(first)) {
    limitInput = first;
  } else {
    action = first;
    limitInput = second;
  }

  const limit = parseLimit(limitInput, t);
  if (typeof limit === 'string') {
    return { error: limit };
  }

  return {
    ...(action ? { action } : {}),
    limit
  };
}

function parseSearchArgs(command: ParsedCommand, t: TranslateFn):
  | { action: string; since: Date; until: Date; actorWid?: string | undefined; target?: string | undefined; limit: number }
  | { error: string } {
  const action = command.args[0];
  if (!action) {
    return { error: t('core.audit.usageSearch') };
  }

  const options = new Map<string, string>();
  for (const token of command.args.slice(1)) {
    const equalsIndex = token.indexOf('=');
    if (equalsIndex <= 0) {
      return { error: t('core.audit.invalidFilter', { token }) };
    }
    options.set(token.slice(0, equalsIndex).toLowerCase(), token.slice(equalsIndex + 1));
  }

  const sinceValue = options.get('since');
  const untilValue = options.get('until');
  const since = sinceValue ? parseAuditDate(sinceValue, 'since') : daysAgo(DEFAULT_SEARCH_WINDOW_DAYS);
  if (typeof since === 'string') {
    return { error: t('core.audit.invalidDate', { field: 'since', value: sinceValue }) };
  }
  const until = untilValue ? parseAuditDate(untilValue, 'until') : nextUtcDay(new Date());
  if (typeof until === 'string') {
    return { error: t('core.audit.invalidDate', { field: 'until', value: untilValue }) };
  }
  if (since >= until) {
    return { error: t('core.audit.invalidRange') };
  }

  const limit = parseLimit(options.get('limit'), t);
  if (typeof limit === 'string') {
    return { error: limit };
  }

  const actorInput = options.get('actor');
  const actorWid = actorInput
    ? actorInput.startsWith('@') && command.mentions[0]
      ? command.mentions[0]
      : actorInput
    : undefined;

  return {
    action,
    since,
    until,
    ...(actorWid ? { actorWid } : {}),
    ...(options.get('target') ? { target: options.get('target') } : {}),
    limit
  };
}

function parseLimit(
  value: string | undefined,
  t: TranslateFn
): number | string {
  if (!value) {
    return DEFAULT_AUDIT_LIMIT;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_AUDIT_LIMIT) {
    return t('core.audit.invalidLimit', { max: MAX_AUDIT_LIMIT });
  }
  return parsed;
}

function parseAuditDate(value: string, field: 'since' | 'until'): Date | 'invalid' {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return 'invalid';
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    return 'invalid';
  }
  return field === 'since' ? date : nextUtcDay(date);
}

function daysAgo(days: number): Date {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

function nextUtcDay(date: Date): Date {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + 1);
  next.setUTCHours(0, 0, 0, 0);
  return next;
}

function formatAuditRow(row: AuditEventRecord): string {
  const metadata = asObject(row.metadataJson);
  const targetSummary = row.targetJson ? summarizeAuditValue(row.targetJson, 120) : null;
  const parts = [
    row.createdAt.toISOString(),
    `id=${row.id}`,
    `action=${row.action}`,
    `actor=${row.actorWid ? formatUserLabel(row.actorWid, row.actorDisplayName) : 'system'}`,
    typeof metadata?.outcome === 'string' ? `outcome=${metadata.outcome}` : undefined,
    typeof metadata?.command === 'string' ? `command=${metadata.command}` : undefined,
    row.scopeId ? `scope=${row.scopeName ?? row.scopeId}(${row.scopeId})` : undefined,
    row.groupChatId ? `group=${row.groupDisplayName ?? row.groupChatId}(${row.groupChatId})` : undefined,
    targetSummary?.text ? `target=${targetSummary.text}` : undefined
  ].filter((entry): entry is string => Boolean(entry));

  return truncateInline(parts.join(' '), MAX_AUDIT_LINE_LENGTH);
}

function formatAuditDetail(
  row: AuditEventRecord,
  t: TranslateFn
): string {
  const metadataSummary = row.metadataJson ? summarizeAuditValue(row.metadataJson, MAX_AUDIT_DETAIL_LENGTH) : null;
  const targetSummary = row.targetJson ? summarizeAuditValue(row.targetJson, MAX_AUDIT_DETAIL_LENGTH) : null;
  const lines = [
    `id=${row.id}`,
    `createdAt=${row.createdAt.toISOString()}`,
    `action=${row.action}`,
    `actor=${row.actorWid ? formatUserLabel(row.actorWid, row.actorDisplayName) : t('core.audit.systemActor')}`,
    row.scopeId ? `scope=${row.scopeName ?? row.scopeId}(${row.scopeId})` : undefined,
    row.groupChatId ? `group=${row.groupDisplayName ?? row.groupChatId}(${row.groupChatId})` : undefined,
    targetSummary?.text ? `target=${targetSummary.text}` : undefined,
    metadataSummary?.text ? `metadata=${metadataSummary.text}` : undefined,
    metadataSummary?.truncated || targetSummary?.truncated ? t('core.audit.payloadTruncated') : undefined
  ].filter((entry): entry is string => Boolean(entry));

  return lines.join('\n');
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function truncateInline(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

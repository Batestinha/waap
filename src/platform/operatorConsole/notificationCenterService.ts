import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { AuditEventRecord } from '../audit';
import { prisma } from '../db/prisma';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import type { OperatorConsoleOperationsService } from './operationsService';
import { operatorConsoleOverview } from './overviewService';
import type {
  OperatorConsoleNotification,
  OperatorConsoleNotificationDomain,
  OperatorConsoleNotificationListResponse,
  OperatorConsoleNotificationSeverity,
  OperatorConsoleNotificationStatus,
  OperatorConsoleNotificationSummary,
  OperatorConsoleOverviewAction,
  OperatorConsoleOverviewActionIcon,
  OperatorConsoleOverviewIncident
} from './types';

const NOTIFICATION_LIST_LIMIT_DEFAULT = 30;
const NOTIFICATION_LIST_LIMIT_MAX = 100;
const AUDIT_NOTIFICATION_SCAN_LIMIT = 50;

const notificationSeveritySchema = z.enum(['info', 'warning', 'critical']);
const notificationDomainSchema = z.enum(['database', 'runtime', 'whatsapp', 'plugins', 'security', 'system']);
const notificationStatusSchema = z.enum(['active', 'unread', 'read', 'dismissed', 'resolved', 'all']);

const notificationListQuerySchema = z.object({
  status: z.preprocess(firstQueryValue, notificationStatusSchema.optional()).default('active'),
  severity: z.preprocess(firstQueryValue, notificationSeveritySchema.optional()),
  domain: z.preprocess(firstQueryValue, notificationDomainSchema.optional()),
  q: z.preprocess(firstQueryValue, z.string().trim().min(1).max(200).optional()),
  cursor: z.preprocess(firstQueryValue, z.string().trim().min(1).optional()),
  limit: z.preprocess(firstQueryValue, z.coerce.number().int().positive().max(NOTIFICATION_LIST_LIMIT_MAX).optional())
});

const notificationUpdateSchema = z.object({
  read: z.boolean().optional(),
  dismissed: z.boolean().optional(),
  resolved: z.boolean().optional()
});

export interface OperatorConsoleNotificationCenterProvider {
  summary(): Promise<OperatorConsoleNotificationSummary>;
  list(input?: unknown): Promise<OperatorConsoleNotificationListResponse>;
  updateNotification(id: string, input?: unknown): Promise<OperatorConsoleNotification>;
  markAllRead(input?: unknown): Promise<OperatorConsoleNotificationSummary>;
}

export interface OperatorConsoleNotificationCenterDeps {
  accountRuntimes: OperatorConsoleAccountRuntimeService;
  operations: OperatorConsoleOperationsService;
  db?: PrismaClient | undefined;
}

interface NotificationSourceRecord {
  sourceKind: string;
  sourceId: string;
  severity: OperatorConsoleNotificationSeverity;
  domain: OperatorConsoleNotificationDomain;
  title: string;
  detail: string;
  primaryLabel: string | null;
  referenceId: string | null;
  actions: OperatorConsoleOverviewAction[];
  metadata: Record<string, unknown>;
  occurredAt: Date;
}

type NotificationRow = Prisma.OperatorConsoleNotificationGetPayload<Record<string, never>>;

export class OperatorConsoleNotificationCenterService implements OperatorConsoleNotificationCenterProvider {
  private readonly db: PrismaClient;

  constructor(private readonly deps: OperatorConsoleNotificationCenterDeps) {
    this.db = deps.db ?? prisma;
  }

  async summary(): Promise<OperatorConsoleNotificationSummary> {
    await this.refreshSources();
    return this.summaryCounts();
  }

  async list(input: unknown = {}): Promise<OperatorConsoleNotificationListResponse> {
    const query = notificationListQuerySchema.parse(input ?? {});
    await this.refreshSources();
    const limit = query.limit ?? NOTIFICATION_LIST_LIMIT_DEFAULT;
    const rows = await this.db.operatorConsoleNotification.findMany({
      where: notificationListWhere(query),
      orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
      take: limit + 1
    });
    const visibleRows = rows.slice(0, limit);
    return {
      generatedAt: new Date().toISOString(),
      notifications: visibleRows.map(notificationDto),
      nextCursor: rows.length > limit ? encodeCursor(rows[limit]) : null,
      summary: await this.summaryCounts()
    };
  }

  async updateNotification(id: string, input: unknown = {}): Promise<OperatorConsoleNotification> {
    const body = notificationUpdateSchema.parse(input ?? {});
    const now = new Date();
    const data: Prisma.OperatorConsoleNotificationUpdateInput = {};
    if (body.read !== undefined) {
      data.readAt = body.read ? now : null;
    }
    if (body.dismissed !== undefined) {
      data.dismissedAt = body.dismissed ? now : null;
      if (body.dismissed) {
        data.readAt = now;
      }
    }
    if (body.resolved !== undefined) {
      data.resolvedAt = body.resolved ? now : null;
    }
    const row = await this.db.operatorConsoleNotification.update({
      where: { id },
      data
    });
    return notificationDto(row);
  }

  async markAllRead(_input: unknown = {}): Promise<OperatorConsoleNotificationSummary> {
    await this.refreshSources();
    await this.db.operatorConsoleNotification.updateMany({
      where: {
        readAt: null,
        dismissedAt: null,
        resolvedAt: null
      },
      data: { readAt: new Date() }
    });
    return this.summaryCounts();
  }

  private async refreshSources(): Promise<void> {
    const now = new Date();
    const overview = await operatorConsoleOverview({
      accountRuntimes: this.deps.accountRuntimes,
      operations: this.deps.operations
    });
    const incidentSources = overview.incidents.map(notificationFromIncident);
    const currentIncidentSourceIds = incidentSources.map((source) => source.sourceId);
    await Promise.all(incidentSources.map((source) => this.upsertSource(source, now)));
    await this.resolveMissingOverviewIncidents(currentIncidentSourceIds, now);

    const auditEvents = await this.deps.operations.auditRecent({ limit: AUDIT_NOTIFICATION_SCAN_LIMIT }).catch(() => []);
    await Promise.all(auditEvents
      .map(notificationFromAuditEvent)
      .filter((source): source is NotificationSourceRecord => Boolean(source))
      .map((source) => this.upsertSource(source, now)));
  }

  private async upsertSource(input: NotificationSourceRecord, now: Date): Promise<void> {
    const contentHash = notificationContentHash(input);
    const existing = await this.db.operatorConsoleNotification.findUnique({
      where: { sourceKind_sourceId: { sourceKind: input.sourceKind, sourceId: input.sourceId } }
    });
    const baseData = notificationWriteData(input, contentHash, now);
    if (!existing) {
      await this.db.operatorConsoleNotification.create({
        data: {
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          firstSeenAt: now,
          ...baseData
        }
      });
      return;
    }

    const resetState = Boolean(existing.resolvedAt) || (existing.contentHash !== contentHash && !existing.dismissedAt);
    await this.db.operatorConsoleNotification.update({
      where: { id: existing.id },
      data: {
        ...baseData,
        resolvedAt: null,
        ...(resetState ? { readAt: null, dismissedAt: null } : {})
      }
    });
  }

  private async resolveMissingOverviewIncidents(currentSourceIds: string[], now: Date): Promise<void> {
    await this.db.operatorConsoleNotification.updateMany({
      where: {
        sourceKind: 'overview.incident',
        resolvedAt: null,
        ...(currentSourceIds.length ? { sourceId: { notIn: currentSourceIds } } : {})
      },
      data: { resolvedAt: now }
    });
  }

  private async summaryCounts(): Promise<OperatorConsoleNotificationSummary> {
    const [active, unread, dismissed, resolved, critical, warning, info] = await Promise.all([
      this.db.operatorConsoleNotification.count({ where: activeWhere() }),
      this.db.operatorConsoleNotification.count({ where: { ...activeWhere(), readAt: null } }),
      this.db.operatorConsoleNotification.count({ where: { dismissedAt: { not: null } } }),
      this.db.operatorConsoleNotification.count({ where: { dismissedAt: null, resolvedAt: { not: null } } }),
      this.db.operatorConsoleNotification.count({ where: { ...activeWhere(), severity: 'critical' } }),
      this.db.operatorConsoleNotification.count({ where: { ...activeWhere(), severity: 'warning' } }),
      this.db.operatorConsoleNotification.count({ where: { ...activeWhere(), severity: 'info' } })
    ]);
    return {
      generatedAt: new Date().toISOString(),
      active,
      unread,
      dismissed,
      resolved,
      critical,
      warning,
      info
    };
  }
}

function notificationListWhere(query: z.infer<typeof notificationListQuerySchema>): Prisma.OperatorConsoleNotificationWhereInput {
  const conditions: Prisma.OperatorConsoleNotificationWhereInput[] = [];
  conditions.push(statusWhere(query.status));
  if (query.severity) {
    conditions.push({ severity: query.severity });
  }
  if (query.domain) {
    conditions.push({ domain: query.domain });
  }
  if (query.q) {
    conditions.push(searchWhere(query.q));
  }
  if (query.cursor) {
    conditions.push(cursorWhere(query.cursor));
  }
  return conditions.length ? { AND: conditions } : {};
}

function statusWhere(status: OperatorConsoleNotificationStatus): Prisma.OperatorConsoleNotificationWhereInput {
  switch (status) {
    case 'unread':
      return { ...activeWhere(), readAt: null };
    case 'read':
      return { ...activeWhere(), readAt: { not: null } };
    case 'dismissed':
      return { dismissedAt: { not: null } };
    case 'resolved':
      return { dismissedAt: null, resolvedAt: { not: null } };
    case 'all':
      return {};
    case 'active':
    default:
      return activeWhere();
  }
}

function activeWhere(): Prisma.OperatorConsoleNotificationWhereInput {
  return {
    dismissedAt: null,
    resolvedAt: null
  };
}

function searchWhere(query: string): Prisma.OperatorConsoleNotificationWhereInput {
  return {
    OR: [
      { title: { contains: query, mode: 'insensitive' } },
      { detail: { contains: query, mode: 'insensitive' } },
      { primaryLabel: { contains: query, mode: 'insensitive' } },
      { referenceId: { contains: query, mode: 'insensitive' } },
      { sourceId: { contains: query, mode: 'insensitive' } }
    ]
  };
}

function cursorWhere(value: string): Prisma.OperatorConsoleNotificationWhereInput {
  const decoded = decodeCursor(value);
  if (!decoded) {
    return {};
  }
  return {
    OR: [
      { lastSeenAt: { lt: decoded.lastSeenAt } },
      { lastSeenAt: decoded.lastSeenAt, id: { lt: decoded.id } }
    ]
  };
}

function encodeCursor(row: NotificationRow | undefined): string | null {
  if (!row) {
    return null;
  }
  return Buffer.from(JSON.stringify({
    lastSeenAt: row.lastSeenAt.toISOString(),
    id: row.id
  }), 'utf8').toString('base64url');
}

function decodeCursor(value: string): { lastSeenAt: Date; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { lastSeenAt?: unknown; id?: unknown };
    const lastSeenAt = typeof parsed.lastSeenAt === 'string' ? new Date(parsed.lastSeenAt) : null;
    const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
    if (!lastSeenAt || Number.isNaN(lastSeenAt.valueOf()) || !id) {
      return null;
    }
    return { lastSeenAt, id };
  } catch {
    return null;
  }
}

function notificationFromIncident(incident: OperatorConsoleOverviewIncident): NotificationSourceRecord {
  return {
    sourceKind: 'overview.incident',
    sourceId: incident.id,
    severity: incident.severity,
    domain: incident.domain,
    title: incident.title,
    detail: incident.detail,
    primaryLabel: incident.primaryLabel ?? null,
    referenceId: incident.referenceId ?? null,
    actions: incident.actions,
    metadata: { source: 'overview', domain: incident.domain },
    occurredAt: new Date()
  };
}

function notificationFromAuditEvent(event: AuditEventRecord): NotificationSourceRecord | null {
  if (!auditEventShouldNotify(event.action)) {
    return null;
  }
  const targetLabel = labelFromAuditValue(event.targetJson)
    ?? event.groupDisplayName?.trim()
    ?? event.scopeName?.trim()
    ?? event.groupChatId?.trim()
    ?? event.scopeId?.trim()
    ?? null;
  const actorLabel = event.actorDisplayName?.trim() || event.actorWid?.trim() || 'system';
  const title = auditTitle(event.action);
  return {
    sourceKind: 'audit.event',
    sourceId: event.id,
    severity: auditSeverity(event.action),
    domain: auditDomain(event.action),
    title,
    detail: targetLabel
      ? `${actorLabel} performed ${event.action} for ${targetLabel}.`
      : `${actorLabel} performed ${event.action}.`,
    primaryLabel: targetLabel,
    referenceId: event.id,
    actions: auditActions(event.action),
    metadata: {
      source: 'audit',
      action: event.action,
      actorWid: event.actorWid ?? null,
      scopeId: event.scopeId ?? null,
      groupId: event.groupId ?? null
    },
    occurredAt: event.createdAt
  };
}

function auditEventShouldNotify(action: string): boolean {
  return [
    'operator_console.',
    'owner.',
    'subowner.',
    'permission.',
    'plugin.',
    'group.deletedFromManagement',
    'group.enrolled',
    'group.unenrolled',
    'scope.created',
    'assistant.tool.denied',
    'assistant.failed',
    'plugin.hook.failed'
  ].some((prefix) => action.startsWith(prefix));
}

function auditTitle(action: string): string {
  if (action.startsWith('permission.') || action.startsWith('owner.') || action.startsWith('subowner.')) {
    return 'Access control changed';
  }
  if (action.startsWith('plugin.trust')) {
    return 'Plugin trust changed';
  }
  if (action.startsWith('plugin.')) {
    return 'Plugin state changed';
  }
  if (action.startsWith('operator_console.')) {
    return 'Operator console changed';
  }
  if (action.startsWith('group.') || action.startsWith('scope.')) {
    return 'Managed scope changed';
  }
  if (action.includes('failed') || action.includes('denied')) {
    return 'Operational action needs review';
  }
  return 'Operator activity recorded';
}

function auditSeverity(action: string): OperatorConsoleNotificationSeverity {
  if (action.includes('failed') || action.includes('denied') || action.includes('blocked')) {
    return 'warning';
  }
  if (
    action.startsWith('owner.') ||
    action.startsWith('subowner.') ||
    action.startsWith('permission.') ||
    action.startsWith('plugin.trust') ||
    action.startsWith('operator_console.bootstrap')
  ) {
    return 'warning';
  }
  return 'info';
}

function auditDomain(action: string): OperatorConsoleNotificationDomain {
  if (action.startsWith('owner.') || action.startsWith('subowner.') || action.startsWith('permission.')) {
    return 'security';
  }
  if (action.startsWith('plugin.') || action.startsWith('plugin.hook')) {
    return 'plugins';
  }
  if (action.startsWith('group.') || action.startsWith('scope.')) {
    return 'whatsapp';
  }
  return 'system';
}

function auditActions(action: string): OperatorConsoleOverviewAction[] {
  if (action.startsWith('owner.') || action.startsWith('subowner.') || action.startsWith('permission.')) {
    return [navigateAction('Open access', '/bot/access', 'eye')];
  }
  if (action.startsWith('plugin.')) {
    return [navigateAction('Open plugins', '/plugins/wabs', 'settings')];
  }
  if (action.startsWith('group.')) {
    return [navigateAction('Open groups', '/bot/people/groups', 'eye')];
  }
  if (action.startsWith('scope.')) {
    return [navigateAction('Open scopes', '/bot/scopes', 'eye')];
  }
  if (action.startsWith('operator_console.')) {
    return [navigateAction('Open settings', '/operator-console/settings', 'settings')];
  }
  return [];
}

function navigateAction(label: string, path: string, icon: OperatorConsoleOverviewActionIcon): OperatorConsoleOverviewAction {
  return {
    kind: 'navigate',
    label,
    path,
    icon
  };
}

function notificationWriteData(
  input: NotificationSourceRecord,
  contentHash: string,
  now: Date
): Omit<Prisma.OperatorConsoleNotificationUncheckedCreateInput, 'id' | 'sourceKind' | 'sourceId' | 'firstSeenAt'> {
  return {
    contentHash,
    severity: input.severity,
    domain: input.domain,
    title: input.title,
    detail: input.detail,
    primaryLabel: input.primaryLabel,
    referenceId: input.referenceId,
    actionsJson: jsonValue(input.actions),
    metadataJson: jsonValue(input.metadata),
    occurredAt: input.occurredAt,
    lastSeenAt: now
  };
}

function notificationContentHash(input: NotificationSourceRecord): string {
  return createHash('sha256')
    .update(stableJson({
      severity: input.severity,
      domain: input.domain,
      title: input.title,
      detail: input.detail,
      primaryLabel: input.primaryLabel,
      referenceId: input.referenceId,
      actions: input.actions,
      metadata: input.metadata
    }))
    .digest('hex');
}

function notificationDto(row: NotificationRow): OperatorConsoleNotification {
  return {
    id: row.id,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId,
    severity: notificationSeverity(row.severity),
    domain: notificationDomain(row.domain),
    title: row.title,
    detail: row.detail,
    primaryLabel: row.primaryLabel,
    referenceId: row.referenceId,
    actions: actionsFromJson(row.actionsJson),
    metadata: recordFromJson(row.metadataJson),
    occurredAt: row.occurredAt.toISOString(),
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    dismissedAt: row.dismissedAt?.toISOString() ?? null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null
  };
}

function actionsFromJson(value: unknown): OperatorConsoleOverviewAction[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): OperatorConsoleOverviewAction[] => {
    const record = asRecord(entry);
    const kind = stringValue(record.kind);
    const label = stringValue(record.label);
    const path = stringValue(record.path);
    const icon = overviewActionIcon(record.icon);
    if (kind === 'navigate' && label && path && icon) {
      return [{ kind, label, path, icon }];
    }
    const method = stringValue(record.method);
    if (
      kind === 'request' &&
      label &&
      path &&
      icon &&
      (method === 'POST' || method === 'PATCH' || method === 'DELETE')
    ) {
      return [{
        kind,
        label,
        path,
        icon,
        method,
        ...(record.confirm === true ? { confirm: true } : {})
      }];
    }
    return [];
  });
}

function overviewActionIcon(value: unknown): OperatorConsoleOverviewActionIcon | null {
  const icon = stringValue(value);
  return icon === 'eye' ||
    icon === 'settings' ||
    icon === 'play' ||
    icon === 'stop' ||
    icon === 'restart' ||
    icon === 'refresh' ||
    icon === 'external'
    ? icon
    : null;
}

function notificationSeverity(value: string): OperatorConsoleNotificationSeverity {
  return value === 'critical' || value === 'warning' || value === 'info' ? value : 'info';
}

function notificationDomain(value: string): OperatorConsoleNotificationDomain {
  return value === 'database' ||
    value === 'runtime' ||
    value === 'whatsapp' ||
    value === 'plugins' ||
    value === 'security' ||
    value === 'system'
    ? value
    : 'system';
}

function labelFromAuditValue(value: unknown): string | null {
  const record = asRecord(value);
  return [
    record.displayName,
    record.label,
    record.name,
    record.title,
    record.pluginId,
    record.scopeId,
    record.chatId,
    record.wid,
    record.targetWid,
    record.id
  ].map((candidate) => stringValue(candidate)).find(Boolean) ?? null;
}

function recordFromJson(value: unknown): Record<string, unknown> {
  return asRecord(value);
}

function jsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(stableJson(value)) as Prisma.InputJsonValue;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (!value || typeof value !== 'object') {
    return value === undefined ? null : value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stableValue(entry)])
  );
}

function firstQueryValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value).trim();
}

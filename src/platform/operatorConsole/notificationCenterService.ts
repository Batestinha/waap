import { installedPluginsPath } from './pluginNavigation';
import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { AuditEventRecord } from '../audit';
import { prisma } from '../db/prisma';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import type { OperatorConsoleOperationsService } from './operationsService';
import { operatorNotificationSnapshot, type OperatorNotificationSnapshot } from './overviewService';
import { NOTIFICATION_CATEGORIES, categoryForDomain, classifyNotificationAudit, notificationPreferences, notificationPreferencesPatchSchema,
  type NotificationCategory, type NotificationPreferencesResponse } from './notificationPolicy';
import type { OperatorConsoleNotification, OperatorConsoleNotificationDomain, OperatorConsoleNotificationListResponse,
  OperatorConsoleNotificationSeverity, OperatorConsoleNotificationStatus, OperatorConsoleNotificationSummary,
  OperatorConsoleOverviewAction, OperatorConsoleOverviewActionIcon } from './types';

export const NOTIFICATION_COLLECTION_INTERVAL_MS = 30_000;
export const NOTIFICATION_STATE_KEY = 'operatorConsole.notifications.collector.v2';
export const NOTIFICATION_PREFERENCES_KEY = 'operatorConsole.notifications.preferences';
const TRANSIENT_MS = 60_000;
const QUIET_FAILURE_MS = 15 * 60_000;
const BATCH_SIZE = 250;
const LIST_DEFAULT = 30;
const notificationStatusSchema = z.enum(['active', 'unread', 'read', 'dismissed', 'resolved', 'all']);
const querySchema = z.object({
  status: z.preprocess(firstQueryValue, notificationStatusSchema.optional()).default('active'),
  actionableOnly:z.preprocess(firstQueryValue,z.enum(['true','false']).optional()),
  severity: z.preprocess(firstQueryValue, z.enum(['info', 'warning', 'critical']).optional()),
  domain: z.preprocess(firstQueryValue, z.enum(['database', 'runtime', 'whatsapp', 'plugins', 'security', 'system']).optional()),
  q: z.preprocess(firstQueryValue, z.string().trim().max(200).optional()),
  cursor: z.preprocess(firstQueryValue, z.string().optional()),
  limit: z.preprocess(firstQueryValue, z.coerce.number().int().min(1).max(100).optional())
});
const updateSchema = z.object({ read: z.boolean().optional(), dismissed: z.boolean().optional(), resolved: z.boolean().optional() }).strict();
type Row = Prisma.OperatorConsoleNotificationGetPayload<Record<string, never>>;
type Db = Prisma.TransactionClient;
type Cursor = { at: string; id: string };
type Observation = { episode?: number; announced?: boolean; since: number; last: number; missingSince?: number; domain: OperatorConsoleNotificationDomain };
interface CollectorState {
  version: 2; cutoverAt: string; cursor: Cursor | null; observations: Record<string, Observation>;
  operatorStops: string[]; lastSuccessAt: string | null; lastCollectedAt: string | null; incomplete: string[];
}
export interface NotificationSource {
  sourceKind: 'incident.v2' | 'audit.problem.v2' | 'audit.event.v2'; sourceId: string;
  category: NotificationCategory; domain: OperatorConsoleNotificationDomain; severity: OperatorConsoleNotificationSeverity;
  title: string; detail: string; primaryLabel: string | null; referenceId: string | null;
  actions: OperatorConsoleOverviewAction[]; metadata: Record<string, unknown>; occurredAt: Date;
}
export interface OperatorConsoleNotificationCenterProvider {
  summary(): Promise<OperatorConsoleNotificationSummary>;
  list(input?: unknown): Promise<OperatorConsoleNotificationListResponse>;
  updateNotification(id: string, input?: unknown): Promise<OperatorConsoleNotification>;
  markAllRead(input?: unknown): Promise<OperatorConsoleNotificationSummary>;
  preferences(): Promise<NotificationPreferencesResponse>;
  updatePreferences(input: unknown): Promise<NotificationPreferencesResponse>;
  start?(): void;
  stop?(): Promise<void>;
}
export interface OperatorConsoleNotificationCenterDeps {
  accountRuntimes: OperatorConsoleAccountRuntimeService; operations: OperatorConsoleOperationsService;
  db?: PrismaClient | undefined; now?: (() => Date) | undefined;
  snapshot?: (() => Promise<OperatorNotificationSnapshot>) | undefined;
}

export class OperatorConsoleNotificationCenterService implements OperatorConsoleNotificationCenterProvider {
  private readonly db: PrismaClient;
  private readonly now: () => Date;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private inFlight: Promise<void> | undefined;
  private lastFailure: string | null = null;
  constructor(private readonly deps: OperatorConsoleNotificationCenterDeps) { this.db = deps.db ?? prisma; this.now = deps.now ?? (() => new Date()); }

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      try { await this.collect(); } catch { /* Exposed in collection health; never convert a read failure into recovery. */ }
      if (this.running) { this.timer = setTimeout(() => void tick(), NOTIFICATION_COLLECTION_INTERVAL_MS); this.timer.unref(); }
    };
    void tick();
  }
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.inFlight?.catch(() => undefined);
  }
  collect(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.collectOnce().then(() => { this.lastFailure = null; })
      .catch((error: unknown) => { this.lastFailure = 'Notification collection is temporarily unavailable.'; throw error; })
      .finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
  async preferences(): Promise<NotificationPreferencesResponse> {
    const row = await this.db.botSetting.findUnique({ where: { key: NOTIFICATION_PREFERENCES_KEY } });
    const values = notificationPreferences(row?.valueJson);
    return { categories: NOTIFICATION_CATEGORIES.map((category) => ({ ...category, enabled: values[category.id] })) };
  }
  async updatePreferences(input: unknown): Promise<NotificationPreferencesResponse> {
    const patch = notificationPreferencesPatchSchema.parse(input);
    await this.db.$transaction(async (tx) => {
      await collectorLock(tx);
      const row = await tx.botSetting.findUnique({ where: { key: NOTIFICATION_PREFERENCES_KEY } });
      const values = { ...notificationPreferences(row?.valueJson), ...patch.categories };
      await tx.botSetting.upsert({ where: { key: NOTIFICATION_PREFERENCES_KEY }, create: { key: NOTIFICATION_PREFERENCES_KEY, valueJson: values }, update: { valueJson: values } });
    });
    return this.preferences();
  }
  async summary(): Promise<OperatorConsoleNotificationSummary> { return this.summaryCounts(); }
  async list(input: unknown = {}): Promise<OperatorConsoleNotificationListResponse> {
    const query = querySchema.parse(input);
    const where = await this.listWhere(query);
    const limit = query.limit ?? LIST_DEFAULT;
    const rows = await this.db.operatorConsoleNotification.findMany({ where, orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }], take: limit + 1 });
    const visible = rows.slice(0, limit);
    return { generatedAt: this.now().toISOString(), notifications: visible.map(notificationDto),
      nextCursor: rows.length > limit ? encodeCursor(visible[visible.length - 1]!) : null, summary: await this.summaryCounts() };
  }
  async updateNotification(id: string, input: unknown = {}): Promise<OperatorConsoleNotification> {
    const body = updateSchema.parse(input);
    const now = this.now();
    const data: Prisma.OperatorConsoleNotificationUpdateInput = {};
    if (body.read !== undefined) data.readAt = body.read ? now : null;
    if (body.dismissed !== undefined) { data.dismissedAt = body.dismissed ? now : null; if (body.dismissed) data.readAt = now; }
    if (body.resolved !== undefined) data.resolvedAt = body.resolved ? now : null;
    if (body.dismissed === false) data.archivedAt = null;
    return notificationDto(await this.db.operatorConsoleNotification.update({ where: { id }, data }));
  }
  async markAllRead(_input: unknown = {}): Promise<OperatorConsoleNotificationSummary> {
    await this.db.operatorConsoleNotification.updateMany({ where: { ...await this.activeWhere(), readAt: null }, data: { readAt: this.now() } });
    return this.summaryCounts();
  }

  private async collectOnce(): Promise<void> {
    const now = this.now();
    const snapshot = await (this.deps.snapshot?.() ?? operatorNotificationSnapshot(this.deps));
    await this.db.$transaction(async (tx) => {
      await collectorLock(tx);
      const stateRow = await tx.botSetting.findUnique({ where: { key: NOTIFICATION_STATE_KEY } });
      const state = (stateRow?.valueJson ?? {
        version: 2, cutoverAt: now.toISOString(), cursor: null, observations: {}, operatorStops: [], lastSuccessAt: null, lastCollectedAt: null, incomplete: []
      }) as unknown as CollectorState;
      if (state.lastCollectedAt && state.lastCollectedAt >= now.toISOString()) return;
      const preferenceRow = await tx.botSetting.findUnique({ where: { key: NOTIFICATION_PREFERENCES_KEY } });
      const preferences = notificationPreferences(preferenceRow?.valueJson);
      const stopped = new Set(state.operatorStops);
      snapshot.stoppedByOperator.forEach((id) => stopped.add(id));
      snapshot.startedByOperator.forEach((id) => stopped.delete(id));
      state.operatorStops = [...stopped];
      const present = new Set<string>();
      for (const incident of snapshot.incidents) {
        const update = incident.id.startsWith('plugin-update:');
        if (incident.severity === 'info' && !update) continue;
        if (incident.id.startsWith('runtime-stopped-') && stopped.has(incident.id.slice('runtime-stopped-'.length))) continue;
        const sourceId = incident.id;
        present.add(sourceId);
        const previous = state.observations[sourceId];
        const observation: Observation = previous ?? { episode: now.getTime(), since: now.getTime(), last: now.getTime(), domain: incident.domain };
        if (now.getTime() - observation.last > NOTIFICATION_COLLECTION_INTERVAL_MS * 2.5 || (!observation.announced && observation.missingSince !== undefined)) observation.since = now.getTime();
        delete observation.missingSince;
        observation.last = now.getTime();
        state.observations[sourceId] = observation;
        const category = update ? 'plugin-updates' : categoryForDomain(incident.domain);
        if (!preferences[category]) continue;
        if (!update && incident.severity !== 'critical' && now.getTime() - observation.since < TRANSIENT_MS) continue;
        await this.upsert(tx, { sourceKind: 'incident.v2', sourceId, category, severity: incident.severity, domain: incident.domain,
          title: incident.title, detail: incident.detail, primaryLabel: incident.primaryLabel ?? null, referenceId: incident.referenceId ?? null,
          actions: incident.actions, metadata: { source: 'incident', episode: observation.episode ?? observation.since }, occurredAt: now }, now, !previous);
        observation.announced = true;
      }
      for (const [id, observation] of Object.entries(state.observations)) {
        if (present.has(id)) continue;
        if (!snapshot.completeDomains.includes(observation.domain)) { delete observation.missingSince; continue; }
        observation.missingSince ??= now.getTime();
        if (now.getTime() - observation.missingSince < TRANSIENT_MS) continue;
        await tx.operatorConsoleNotification.updateMany({ where: { sourceKind: 'incident.v2', sourceId: id, resolvedAt: null }, data: { resolvedAt: now } });
        delete state.observations[id];
      }
      // Advance a durable keyset cursor in the same transaction as grouped notifications.
      // Bounded batches avoid one audit burst monopolizing the collector.
      let drained = false;
      for (let batch = 0; batch < 4; batch++) {
        const rows = await tx.auditLog.findMany({
          where: { AND: [{ createdAt: { gt: new Date(state.cutoverAt), lte: now } }, ...(state.cursor ? [{ OR: [
            { createdAt: { gt: new Date(state.cursor.at) } }, { createdAt: new Date(state.cursor.at), id: { gt: state.cursor.id } }
          ] }] : [])] },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: BATCH_SIZE,
          include: { actor: { select: { wid: true, displayName: true } }, scope: { select: { name: true } }, group: { select: { displayName: true, chatId: true } } }
        });
        for (const row of rows) {
          const event: AuditEventRecord = { ...row, actorWid: row.actor?.wid, actorDisplayName: row.actor?.displayName,
            scopeName: row.scope?.name, groupDisplayName: row.group?.displayName, groupChatId: row.group?.chatId };
          const source = notificationSourceFromAudit(event);
          if (source && preferences[source.category]) await this.upsert(tx, source, now, true);
          state.cursor = { at: row.createdAt.toISOString(), id: row.id };
        }
        if (rows.length < BATCH_SIZE) { drained = true; break; }
      }
      if (drained) await tx.operatorConsoleNotification.updateMany({ where: {
        sourceKind: 'audit.problem.v2', resolvedAt: null, lastOccurredAt: { lte: new Date(now.getTime() - QUIET_FAILURE_MS) }
      }, data: { resolvedAt: now } });
      state.incomplete = ['database', 'runtime', 'whatsapp', 'plugins'].filter((domain) => !snapshot.completeDomains.includes(domain as OperatorConsoleNotificationDomain));
      if (!state.incomplete.length) state.lastSuccessAt = now.toISOString();
      state.lastCollectedAt = now.toISOString();
      await tx.botSetting.upsert({ where: { key: NOTIFICATION_STATE_KEY }, create: { key: NOTIFICATION_STATE_KEY, valueJson: jsonValue(state) }, update: { valueJson: jsonValue(state) } });
    }, { timeout: 60_000 });
  }

  private async upsert(tx: Db, source: NotificationSource, now: Date, newEpisode: boolean): Promise<void> {
    const where = { sourceKind_sourceId: { sourceKind: source.sourceKind, sourceId: source.sourceId } };
    const existing = await tx.operatorConsoleNotification.findUnique({ where });
    const transition = notificationTransition(existing, source, now, source.sourceKind === 'incident.v2' ? asRecord(existing?.metadataJson).episode !== source.metadata.episode : newEpisode);
    const data = { category: source.category, severity: source.severity, domain: source.domain, title: source.title, detail: source.detail,
      primaryLabel: source.primaryLabel, referenceId: source.referenceId, actionsJson: jsonValue(source.actions), metadataJson: jsonValue(source.metadata),
      contentHash: createHash('sha256').update(source.sourceKind + ':' + source.sourceId).digest('hex'), lastSeenAt: now };
    await tx.operatorConsoleNotification.upsert({ where, create: { sourceKind: source.sourceKind, sourceId: source.sourceId, ...data,
      firstSeenAt: now, occurredAt: source.occurredAt, lastOccurredAt: source.occurredAt }, update: { ...data, ...transition } });
  }
  private async activeWhere(): Promise<Prisma.OperatorConsoleNotificationWhereInput> {
    const prefs = await this.preferences();
    return { dismissedAt: null, resolvedAt: null, archivedAt: null, category: { in: prefs.categories.filter((category) => category.enabled).map((category) => category.id) } };
  }
  private async listWhere(query: z.infer<typeof querySchema>): Promise<Prisma.OperatorConsoleNotificationWhereInput> {
    const active = await this.activeWhere();
    const statuses: Record<OperatorConsoleNotificationStatus, Prisma.OperatorConsoleNotificationWhereInput> = {
      active, unread: { ...active, readAt: null }, read: { archivedAt: null, readAt: { not: null } },
      dismissed: { dismissedAt: { not: null } }, resolved: { OR: [{ resolvedAt: { not: null } }, { archivedAt: { not: null } }] }, all: {}
    };
    const conditions: Prisma.OperatorConsoleNotificationWhereInput[] = [statuses[query.status]];
    if(query.actionableOnly === 'true')conditions.push({severity:{in:['warning','critical']}});
    if (query.severity) conditions.push({ severity: query.severity });
    if (query.domain) conditions.push({ domain: query.domain });
    if (query.q) conditions.push({ OR: ['title', 'detail', 'primaryLabel', 'referenceId'].map((field) => ({ [field]: { contains: query.q, mode: 'insensitive' } })) });
    if (query.cursor) {
      let cursor: Cursor;
      try { cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')) as Cursor; } catch { throw Object.assign(new Error('Invalid notification cursor.'), { statusCode: 400 }); }
      if (!cursor.id || !cursor.at || !Number.isFinite(Date.parse(cursor.at))) throw Object.assign(new Error('Invalid notification cursor.'), { statusCode: 400 });
      conditions.push({ OR: [{ occurredAt: { lt: new Date(cursor.at) } }, { occurredAt: new Date(cursor.at), id: { lt: cursor.id } }] });
    }
    return { AND: conditions };
  }
  private async summaryCounts(): Promise<OperatorConsoleNotificationSummary> {
    const activeWhere = await this.activeWhere();
    const count = (where: Prisma.OperatorConsoleNotificationWhereInput) => this.db.operatorConsoleNotification.count({ where });
    const [active, unread, dismissed, resolved, critical, warning, info, stateRow] = await Promise.all([
      count(activeWhere), count({ ...activeWhere, readAt: null }), count({ dismissedAt: { not: null } }),
      count({ OR: [{ resolvedAt: { not: null } }, { archivedAt: { not: null } }] }),
      count({ ...activeWhere, severity: 'critical' }), count({ ...activeWhere, severity: 'warning' }), count({ ...activeWhere, severity: 'info' }),
      this.db.botSetting.findUnique({ where: { key: NOTIFICATION_STATE_KEY } })
    ]);
    const state = stateRow?.valueJson as unknown as CollectorState | undefined;
    const stale = Boolean(this.lastFailure || !state?.lastSuccessAt || state.incomplete?.length || this.now().getTime() - Date.parse(state.lastSuccessAt) > 90_000);
    return { generatedAt: this.now().toISOString(), actionable:critical+warning, active, unread, dismissed, resolved, critical, warning, info,
      collection: { lastSuccessAt: state?.lastSuccessAt ?? null, stale, message: stale ? this.lastFailure ?? 'Some notification sources are unavailable. Existing alerts are retained.' : null } };
  }
}

export function notificationTransition(existing: Pick<Row, 'severity' | 'resolvedAt' | 'lastOccurredAt' | 'occurrenceCount'> | null,
  source: NotificationSource, now: Date, newEpisode: boolean): Prisma.OperatorConsoleNotificationUpdateInput {
  if (!existing) return {};
  const event = source.sourceKind === 'audit.event.v2';
  const quietFailure = source.sourceKind === 'audit.problem.v2' && source.occurredAt.getTime() - existing.lastOccurredAt.getTime() >= QUIET_FAILURE_MS;
  const recurring = !event && (Boolean(existing.resolvedAt) || quietFailure) && newEpisode;
  const escalated = source.severity === 'critical' && existing.severity !== 'critical';
  const actualOccurrence = source.sourceKind !== 'incident.v2' || recurring;
  return {
    ...(actualOccurrence ? { occurrenceCount: { increment: 1 }, lastOccurredAt: source.occurredAt } : {}),
    ...(recurring || escalated ? { readAt: null, dismissedAt: null, resolvedAt: null, occurredAt: now, lastOccurredAt: source.occurredAt } : {})
  };
}
export function notificationSourceFromAudit(event: AuditEventRecord): NotificationSource | null {
  const rule = classifyNotificationAudit(event);
  if (!rule) return null;
  const bucket = Math.floor(event.createdAt.getTime() / (5 * 60_000));
  const key = [rule.category, rule.resourceId, event.action, ...(rule.problem ? [] : [event.actorWid ?? 'system', String(bucket)])].join(':');
  const actor = event.actorDisplayName || event.actorWid || 'System';
  const metadata = asRecord(event.metadataJson);
  const detail = rule.detail ?? (rule.problem ? stringValue(metadata.error ?? metadata.reason ?? metadata.message) || `${rule.title} for ${rule.targetLabel}.`
    : `${actor}: ${event.action} for ${rule.targetLabel}.`);
  const target=asRecord(event.targetJson);
  const params=new URLSearchParams();
  const runtimeId=stringValue(target.runtimeBindingId ?? metadata.runtimeBindingId);if(runtimeId)params.set('runtimeBindingId',runtimeId);
  const pluginId=stringValue(target.pluginId ?? metadata.pluginId);if(pluginId)params.set('plugin',pluginId);
  const chatId=stringValue(target.chatId ?? target.targetWid ?? metadata.chatId);if(chatId)params.set('chatId',chatId);
  const basePath = rule.domain === 'plugins' ? installedPluginsPath : rule.domain === 'security' ? '/bot/access' : rule.domain === 'whatsapp' && chatId ? '/whatsapp/archive' : '/operator-console/overview';
  const path=rule.path ?? basePath+(params.size ? `?${params}` : '');
  return { sourceKind: rule.problem ? 'audit.problem.v2' : 'audit.event.v2', sourceId: createHash('sha256').update(key).digest('hex'),
    category: rule.category, domain: rule.domain, severity: rule.severity, title: rule.title, detail,
    primaryLabel: rule.targetLabel, referenceId: event.id, actions: [{ kind: 'navigate', label: 'Inspect', path, icon: 'eye' }],
    metadata: { action: event.action, resourceId: rule.resourceId }, occurredAt: event.createdAt };
}
async function collectorLock(tx: Db): Promise<void> { await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended('operator-console-notifications-v2', 6912473::bigint))`); }
function encodeCursor(row: Row): string { return Buffer.from(JSON.stringify({ at: row.occurredAt.toISOString(), id: row.id })).toString('base64url'); }
function notificationDto(row: Row): OperatorConsoleNotification {
  return { id: row.id, sourceKind: row.sourceKind, sourceId: row.sourceId, category: row.category as NotificationCategory,
    occurrenceCount: row.occurrenceCount, lastOccurredAt: row.lastOccurredAt.toISOString(), archivedAt: row.archivedAt?.toISOString() ?? null,
    severity: notificationSeverity(row.severity), domain: notificationDomain(row.domain), title: row.title, detail: row.detail,
    primaryLabel: row.primaryLabel, referenceId: row.referenceId, actions: actionsFromJson(row.actionsJson), metadata: recordFromJson(row.metadataJson),
    occurredAt: row.occurredAt.toISOString(), firstSeenAt: row.firstSeenAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null, dismissedAt: row.dismissedAt?.toISOString() ?? null, resolvedAt: row.resolvedAt?.toISOString() ?? null };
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

import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type {
  EventAnnouncementCard,
  EventAnnouncementInput,
  EventAnnouncementStatus
} from '../../../packages/plugin-sdk/src/flow-engine';
import type { ResolvedTemplateMessage } from '../../../packages/plugin-sdk/src/template-mentions';
import type { TranslateFn } from '../../platform/i18n';
import { executeNativeOnce, readNativeOperation } from '../../platform/operatorConsole/nativeOperationReceipt';
import { parseSerializedWhatsAppMessageId } from '../../platform/transport/messageIds';
import { isDefinitelyNotSentTransportError } from '../../platform/transport/transportErrors';
import type { SendTextOptions, TransportAdapter } from '../../platform/transport/transportTypes';
import { DEFAULT_NATIVE_CONTROL_POLICY, type NativeControlPolicy } from '../../platform/whatsappControls/nativeControlPolicy';

/**
 * Declared event announcements. A plugin says what announcing its event consists of; WABP decides how it appears
 * (a WhatsApp event card, or text when no card can be sent) and keeps it matching the event after every change.
 *
 * The plugin's latest declaration is the desired state; what WhatsApp shows is the published state. A sync job brings
 * the published state up to the desired one, and every send it makes is keyed, so a retried job never sends twice.
 */

const isoTime = z.string().datetime({ offset: true });
const message = z
  .object({
    text: z.string().trim().min(1).max(4096),
    inlineMentions: z.boolean().optional(),
    mentionedWids: z.array(z.string().min(1).max(200)).max(256).optional(),
    mentionAll: z.boolean().optional(),
    groupMentions: z.array(z.object({ groupJid: z.string().min(1).max(200), groupSubject: z.string().max(200) }).strict()).max(20).optional()
  })
  .strict();
const card = z
  .object({
    name: z.string().trim().min(1).max(1000),
    description: z.string().max(5000).optional(),
    startsAt: isoTime,
    endsAt: isoTime.optional(),
    timezone: z.string().min(1).max(64).optional(),
    location: z.string().max(1000).optional(),
    call: z.enum(['voice', 'video']).optional(),
    allowGuests: z.boolean().optional()
  })
  .strict()
  .refine((value) => !value.endsAt || Date.parse(value.endsAt) > Date.parse(value.startsAt), {
    message: 'The event must end after it starts.',
    path: ['endsAt']
  });
const key = z.string().trim().min(1).max(128);
/**
 * A card send whose outcome is unknown stays unknown: after this long the announcement goes out as text instead, since
 * a possible second announcement is better than an event nobody hears about.
 */
const UNKNOWN_CARD_GRACE_MS = 15 * 60_000;
const announcementInput = z
  .object({
    scopeId: key,
    eventKey: key,
    groupWid: z.string().trim().min(6).max(200).regex(/@g\.us$/),
    card,
    extras: z.array(message).max(5).optional(),
    fallback: message.optional()
  })
  .strict();

interface Desired {
  card: EventAnnouncementCard;
  extras: ResolvedTemplateMessage[];
  fallback?: ResolvedTemplateMessage | undefined;
  cancelled: boolean;
}
interface Published {
  presentation: 'card' | 'text' | 'none';
  /** The card details WhatsApp shows now; absent for a card a workflow action sent before. */
  card?: EventAnnouncementCard | undefined;
  extrasSent: number;
  cancelled: boolean;
}

export interface EventAnnouncementDeps {
  db: PrismaClient;
  runtimeBindingId: string;
  /** `reason` keeps job IDs distinct: the queue keeps finished jobs and ignores a new one with a retained ID. */
  enqueueSync(eventId: string, reason: string): Promise<void>;
  nativeControls?: (() => Promise<NativeControlPolicy>) | undefined;
  t: TranslateFn;
}

type Row = Prisma.FlowNativeEventGetPayload<Record<string, never>>;

export class EventAnnouncements {
  constructor(private readonly deps: EventAnnouncementDeps) {}

  /** Record what the plugin wants announced; publishing happens in the sync job. */
  async declare(owner: string, raw: EventAnnouncementInput): Promise<EventAnnouncementStatus> {
    const input = announcementInput.parse(raw);
    const group = await this.deps.db.groupRegistry.findFirst({
      where: {
        chatId: input.groupWid,
        runtimeBindingId: this.deps.runtimeBindingId,
        enrollmentStatus: 'ENROLLED',
        chatProfiles: { some: { botProfileId: input.scopeId } }
      },
      select: { id: true, chatId: true }
    });
    if (!group) throw new Error('Choose an enrolled group in the event scope.');
    const identity = { binding: this.deps.runtimeBindingId, owner, scopeId: input.scopeId, eventKey: input.eventKey };
    const desired: Desired = {
      card: input.card,
      extras: input.extras ?? [],
      ...(input.fallback ? { fallback: input.fallback } : {}),
      cancelled: false
    };
    const row = await this.deps.db.flowNativeEvent.upsert({
      where: { binding_owner_scopeId_eventKey: identity },
      create: { ...identity, chatId: group.chatId, groupId: group.id, requestId: 'announcement', desiredJson: json(desired), revision: 1 },
      update: {}
    });
    if (row.revision === 1 && row.publishedRevision === 0 && sameJson(row.desiredJson, desired)) {
      await this.deps.enqueueSync(row.id, 'r1');
      return status(row);
    }
    const before = desiredOf(row);
    if (before?.cancelled || row.cancelled) throw new Error('This event was cancelled; announce a new event with a new key.');
    if ((row.groupId ?? undefined) !== undefined ? row.groupId !== group.id : row.chatId !== group.chatId)
      throw new Error('An announced event stays in its group.');
    // Extras and fallback left out of a later call keep the ones given before.
    const fallback = input.fallback ?? before?.fallback;
    const next: Desired = { ...desired, extras: input.extras ?? before?.extras ?? [], ...(fallback ? { fallback } : {}) };
    if (before && sameJson(before, next)) return status(row);
    const updated = await this.deps.db.flowNativeEvent.update({
      where: { id: row.id },
      data: { desiredJson: json(next), groupId: group.id, revision: { increment: 1 } }
    });
    await this.deps.enqueueSync(updated.id, 'r' + updated.revision);
    return status(updated);
  }

  async cancel(owner: string, scopeId: string, eventKey: string): Promise<EventAnnouncementStatus> {
    const row = await this.deps.db.flowNativeEvent.findUnique({
      where: { binding_owner_scopeId_eventKey: { binding: this.deps.runtimeBindingId, owner, scopeId, eventKey } }
    });
    const desired = row && desiredOf(row);
    // Nothing was announced, so there is nothing to show cancelled.
    if (!row || !desired) return { eventKey, state: 'cancelled' };
    if (desired.cancelled) return status(row);
    const updated = await this.deps.db.flowNativeEvent.update({
      where: { id: row.id },
      data: { desiredJson: json({ ...desired, cancelled: true }), revision: { increment: 1 } }
    });
    await this.deps.enqueueSync(updated.id, 'r' + updated.revision);
    return status(updated);
  }

  async status(owner: string, scopeId: string, eventKey: string): Promise<EventAnnouncementStatus | undefined> {
    const row = await this.deps.db.flowNativeEvent.findUnique({
      where: { binding_owner_scopeId_eventKey: { binding: this.deps.runtimeBindingId, owner, scopeId, eventKey } }
    });
    return row && desiredOf(row) ? status(row) : undefined;
  }

  /** Announcements whose published state lags the desired one: the sweep re-enqueues them. */
  async pendingIds(limit = 200): Promise<string[]> {
    const rows = await this.deps.db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "FlowNativeEvent"
      WHERE "binding" = ${this.deps.runtimeBindingId} AND "desiredJson" IS NOT NULL AND "revision" > "publishedRevision"
      ORDER BY "updatedAt" ASC LIMIT ${limit}`;
    return rows.map((row) => row.id);
  }

  /** Re-enqueue every lagging announcement, once per hour per event. */
  async sweep(): Promise<number> {
    const ids = await this.pendingIds();
    const hour = Math.floor(Date.now() / 3_600_000);
    for (const id of ids) await this.deps.enqueueSync(id, 'sweep-' + hour);
    return ids.length;
  }

  /** Bring one announcement's published state up to its desired state. Throws to retry later. */
  async sync(eventId: string, transport: TransportAdapter): Promise<void> {
    const row = await this.deps.db.flowNativeEvent.findUnique({ where: { id: eventId } });
    const desired = row && desiredOf(row);
    if (!row || !desired || row.publishedRevision >= row.revision) return;
    const revision = row.revision;
    let published = publishedOf(row, desired);
    let messageId = row.messageId ?? undefined;
    const save = async (data: Prisma.FlowNativeEventUpdateInput) => {
      await this.deps.db.flowNativeEvent.update({ where: { id: row.id }, data });
    };
    try {
      if (!published) {
        if (desired.cancelled) {
          published = { presentation: 'none', extrasSent: 0, cancelled: true };
        } else {
          const sent = await this.publish(row, desired, transport);
          messageId = sent.messageId;
          published = sent.published;
          const parent = parseSerializedWhatsAppMessageId(messageId);
          await save({
            messageId,
            ...(published.presentation === 'card' && parent ? { stanzaId: parent.stanzaId } : {}),
            publishedJson: json(published)
          });
        }
      }
      if (!published.cancelled && published.presentation !== 'none' && messageId) {
        const extras = published.presentation === 'text' && desired.fallback ? [] : desired.extras;
        for (let index = published.extrasSent; index < extras.length; index++) {
          await this.sendText(transport, row.chatId, extras[index]!, `event-announcement:${row.id}:extra:${index}`, messageId);
          published = { ...published, extrasSent: index + 1 };
          await save({ publishedJson: json(published) });
        }
        if (desired.cancelled) {
          await this.publishCancellation(row, desired, published, transport, messageId);
          published = { ...published, cancelled: true };
        } else if (!published.card || !sameJson(published.card, desired.card)) {
          published = { ...published, card: await this.publishChange(row, desired, published, transport, messageId, revision) };
        }
      }
      const done = await this.deps.db.flowNativeEvent.updateMany({
        where: { id: row.id, publishedRevision: { lt: revision } },
        data: {
          publishedJson: json(published),
          publishedRevision: revision,
          lastError: null,
          ...(published.cancelled ? { cancelled: true } : {})
        }
      });
      // A newer declaration arrived meanwhile: publish it too.
      if (done.count) {
        const latest = await this.deps.db.flowNativeEvent.findUnique({ where: { id: row.id }, select: { revision: true } });
        if (latest && latest.revision > revision) await this.deps.enqueueSync(row.id, 'r' + latest.revision);
      }
    } catch (error) {
      await save({ lastError: errorText(error) }).catch(() => undefined);
      throw error;
    }
  }

  private async publish(row: Row, desired: Desired, transport: TransportAdapter): Promise<{ messageId: string; published: Published }> {
    const controls = await (this.deps.nativeControls?.() ?? Promise.resolve(DEFAULT_NATIVE_CONTROL_POLICY)).catch(() => DEFAULT_NATIVE_CONTROL_POLICY);
    if (controls.event && typeof transport.sendScheduledEvent === 'function') {
      try {
        const messageId = await this.sendCard(row, desired.card, transport);
        if (messageId) return { messageId, published: { presentation: 'card', card: desired.card, extrasSent: 0, cancelled: false } };
      } catch (error) {
        if (!cardRefused(error)) throw error;
      }
    }
    const text = desired.fallback ?? { text: renderCard(this.deps.t, desired.card) };
    const messageId = await this.sendText(transport, row.chatId, text, `event-announcement:${row.id}:text`);
    return { messageId, published: { presentation: 'text', card: desired.card, extrasSent: 0, cancelled: false } };
  }

  /** The card's message ID, or undefined once an unknown outcome has outlasted the grace period. */
  private async sendCard(row: Row, value: EventAnnouncementCard, transport: TransportAdapter): Promise<string | undefined> {
    const input = { op: 'event.announce', card: value };
    const requestId = `event-announcement:${row.id}:card`;
    const result = (await executeNativeOnce(this.deps.db, this.deps.runtimeBindingId, requestId, input,
      async () => {
        const sent = await transport.sendScheduledEvent(row.chatId, {
          title: value.name,
          description: value.description,
          location: value.location,
          startsAt: new Date(value.startsAt),
          endsAt: value.endsAt ? new Date(value.endsAt) : undefined,
          timezone: value.timezone ?? 'UTC',
          call: value.call,
          extraGuestsAllowed: value.allowGuests
        });
        const parent = parseSerializedWhatsAppMessageId(sent?.messageId);
        if (!parent?.fromMe || parent.remoteChatId !== row.chatId) throw new Error('Missing native event parent receipt.');
        return { messageId: sent!.messageId! };
      },
      (result) => result as Prisma.InputJsonValue)) as { result?: { messageId?: string }; messageId?: string; state?: string };
    const messageId = result.messageId ?? result.result?.messageId;
    if (messageId) return messageId;
    const operation = await readNativeOperation(this.deps.db, this.deps.runtimeBindingId, requestId);
    // FAILED: the send's outcome is unknown. RUNNING this long: the process sending it died.
    if ((operation?.status === 'FAILED' || operation?.status === 'RUNNING')
      && Date.now() - operation.updatedAt.getTime() >= UNKNOWN_CARD_GRACE_MS) return undefined;
    throw new Error('Whether the event card was sent is unknown; it is retried as text after 15 minutes.');
  }

  private async publishChange(row: Row, desired: Desired, published: Published, transport: TransportAdapter, messageId: string, revision: number) {
    if (published.presentation === 'card' && transport.sendNativeWebMessage) {
      try {
        const edited = await executeNativeOnce(this.deps.db, this.deps.runtimeBindingId, `event-announcement:${row.id}:edit:${revision}`,
          { op: 'event.edit', card: desired.card }, () => transport.sendNativeWebMessage!(row.chatId, {
            kind: 'event.edit',
            messageId,
            title: desired.card.name,
            startsAt: new Date(desired.card.startsAt).toISOString(),
            ...(desired.card.endsAt ? { endsAt: new Date(desired.card.endsAt).toISOString() } : {}),
            ...(desired.card.location ? { location: desired.card.location } : {}),
            ...(desired.card.description ? { description: desired.card.description } : {}),
            call: desired.card.call ?? 'none',
            ...(desired.card.allowGuests !== undefined ? { extraGuestsAllowed: desired.card.allowGuests } : {})
          }));
        // An earlier attempt's outcome is unknown: the text reply below says the new details for certain.
        if (!needsReconciliation(edited)) return desired.card;
      } catch (error) {
        if (!cardRefused(error)) throw error;
      }
    }
    // A text announcement, or a card WhatsApp won't edit: reply with the new details.
    await this.sendText(transport, row.chatId, { text: this.deps.t('core.event.announcement.updated') + '\n\n' + renderCard(this.deps.t, desired.card) },
      `event-announcement:${row.id}:update:${revision}`, messageId);
    return desired.card;
  }

  private async publishCancellation(row: Row, desired: Desired, published: Published, transport: TransportAdapter, messageId: string) {
    if (published.presentation === 'card' && transport.sendNativeWebMessage) {
      try {
        const cancelled = await executeNativeOnce(this.deps.db, this.deps.runtimeBindingId, `event-announcement:${row.id}:cancel`, { op: 'event.cancel' },
          () => transport.sendNativeWebMessage!(row.chatId, { kind: 'event.cancel', messageId }));
        if (!needsReconciliation(cancelled)) return;
      } catch (error) {
        if (!cardRefused(error)) throw error;
      }
    }
    await this.sendText(transport, row.chatId, { text: this.deps.t('core.event.announcement.cancelled', { name: desired.card.name }) },
      `event-announcement:${row.id}:cancelled`, messageId);
  }

  private async sendText(transport: TransportAdapter, chatId: string, value: ResolvedTemplateMessage, idempotencyKey: string, quotedMessageId?: string) {
    const options: SendTextOptions = {
      idempotencyKey,
      requiredRemoteChatId: chatId,
      ...(quotedMessageId ? { quotedMessageId } : {}),
      ...(value.inlineMentions !== undefined ? { inlineMentions: value.inlineMentions } : {}),
      ...(value.mentionedWids?.length ? { mentionedWids: value.mentionedWids } : {}),
      ...(value.mentionAll ? { mentionAll: true } : {}),
      ...(value.groupMentions?.length ? { groupMentions: value.groupMentions } : {})
    };
    const sent = await transport.sendText(chatId, value.text, options);
    if (!sent?.messageId) throw new Error('The announcement text send returned no message ID.');
    return sent.messageId;
  }
}

/** The event card, as text, in the time zone the plugin gave (UTC when none). */
export function renderCard(t: TranslateFn, value: EventAnnouncementCard): string {
  const timeZone = validTimeZone(value.timezone) ?? 'UTC';
  const locale = dateLocale(t('core.event.announcement.dateLocale'));
  const format = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short', timeZone }).format(new Date(iso));
  const lines = ['*' + value.name + '*', t('core.event.announcement.when', { when: value.endsAt
    ? t('core.event.announcement.range', { start: format(value.startsAt), end: format(value.endsAt) })
    : format(value.startsAt) })];
  if (value.location) lines.push(t('core.event.announcement.where', { location: value.location }));
  if (value.description) lines.push('', value.description);
  return lines.join('\n');
}

/** The language pack names how dates are written; anything Intl doesn't know falls back to British English. */
function dateLocale(tag: string): string {
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([tag])[0] ?? 'en-GB';
  } catch {
    return 'en-GB';
  }
}

function validTimeZone(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

/** The card itself was refused, or this account can't send cards: announce as text instead of retrying. */
function cardRefused(error: unknown): boolean {
  return (isDefinitelyNotSentTransportError(error) && ['http_client_rejected', 'delivery_rejected'].includes(error.code))
    || (error instanceof Error && error.name === 'TransportCapabilityError');
}

function needsReconciliation(result: unknown): boolean {
  return (result as { state?: unknown } | undefined)?.state === 'reconciliation_required';
}

function desiredOf(row: Row): Desired | undefined {
  return (row.desiredJson ?? undefined) as Desired | undefined;
}

/** A card a workflow action sent before counts as a published card with unknown details: the first sync edits it. */
function publishedOf(row: Row, desired: Desired): Published | undefined {
  if (row.publishedJson) return row.publishedJson as unknown as Published;
  if (row.messageId) return { presentation: 'card', extrasSent: desired.extras.length, cancelled: row.cancelled };
  return undefined;
}

function status(row: Row): EventAnnouncementStatus {
  const desired = desiredOf(row);
  const published = row.publishedJson as Published | null;
  const current = row.publishedRevision >= row.revision;
  return {
    eventKey: row.eventKey,
    state: current ? (desired?.cancelled ? 'cancelled' : 'published') : 'pending',
    ...(published && published.presentation !== 'none' ? { presentation: published.presentation } : {})
  };
}

function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
    : item);
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

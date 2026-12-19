import { ChatPresenceStore } from './chatPresenceStore';
import type { ChatPresence } from '../transport/chatStateEvents';
import { writeChatOrganization } from './chatOrganizationStore';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { ChatEventPublisher } from '../chatEvents/chatEvents';
import type { ChatOrganizationAction, ChatOrganizationSnapshot, ChatReceipt, ChatStateObservation, GroupMessageSent, MessageStar } from '../transport/chatStateEvents';

type Stage = ChatReceipt['type'];
type Recipient = Partial<Record<Stage, string>> & { lid?: string };
type Recipients = Record<string, Recipient>;
export type DeliveryTick = 'sent' | 'delivered' | 'read';
const stages = ['delivered', 'read', 'played'] as const;
const BATCH_SIZE = 200;

export interface DeliveryFacts {
  chatId: string;
  recipientCount: number | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  playedAt: Date | null;
  deliveredCount: number;
  readCount: number;
  playedCount: number;
}

export function deliveryTick(facts?: Pick<DeliveryFacts, 'deliveredAt' | 'readAt'>): DeliveryTick {
  return facts?.readAt ? 'read' : facts?.deliveredAt ? 'delivered' : 'sent';
}

function latest(...values: Array<string | undefined>): string | undefined {
  return values.reduce((a, b) => b && (!a || Date.parse(b) > Date.parse(a)) ? b : a, undefined);
}

export function mergeReceipts(
  previous: (DeliveryFacts & { recipients: Recipients }) | undefined,
  receipts: ChatReceipt[],
  sent?: GroupMessageSent
) {
  const chatId = previous?.chatId ?? sent?.chatId ?? receipts[0]?.chatId;
  if (!chatId) return;
  const group = chatId.endsWith('@g.us');
  const recipientCount = previous?.recipientCount ?? (group ? sent?.recipientCount ?? null : 1);
  const recipients = new Map(Object.entries(previous?.recipients ?? {}));
  const canonicalByLid = new Map([...recipients].flatMap(([key, person]) => person.lid ? [[person.lid, key] as const] : []));
  let changed = !previous || recipientCount !== previous.recipientCount;
  for (const receipt of receipts) {
    // When the provider has a mapping, it sends a PN key and its LID alias.
    const key = canonicalByLid.get(receipt.participant) ?? receipt.participant;
    const alias = receipt.participantAlias;
    const old = recipients.get(key) ?? {};
    const alternate = alias && alias !== key ? recipients.get(alias) : undefined;
    const merged = { ...old };
    if (alias && alias !== key && alias !== old.lid) {
      merged.lid = alias;
      canonicalByLid.set(alias, key);
      changed = true;
    }
    const rank = stages.indexOf(receipt.type);
    for (const [index, stage] of stages.entries()) {
      const known = latest(old[stage], alternate?.[stage]);
      const value = index === rank ? latest(known, receipt.at) : known ?? (index < rank ? receipt.at : undefined);
      if (value) merged[stage] = value;
      if (value !== old[stage]) changed = true;
    }
    recipients.set(key, merged);
    if (alternate) {
      recipients.delete(alias!);
      changed = true;
    }
  }
  if (!changed) return;
  const stageFacts = (stage: Stage) => {
    let count = 0;
    let unlinkedPhones = 0;
    let unlinkedLids = 0;
    let time: string | undefined;
    for (const [key, recipient] of recipients) {
      const at = recipient[stage];
      if (!at) continue;
      time = latest(time, at);
      if (!group || recipient.lid) count++;
      else if (key.endsWith('@lid')) unlinkedLids++;
      else unlinkedPhones++;
    }
    // Unlinked PN and LID receipts may describe the same person. Each namespace
    // provides a lower bound until the local mapping can join them.
    count += Math.max(unlinkedPhones, unlinkedLids);
    return { count, at: recipientCount && count >= recipientCount && time ? new Date(time) : null };
  };
  const delivered = stageFacts('delivered');
  const read = stageFacts('read');
  const played = stageFacts('played');
  return {
    chatId, recipientCount, recipients: Object.fromEntries(recipients),
    deliveredAt: delivered.at, readAt: read.at, playedAt: played.at,
    deliveredCount: delivered.count, readCount: read.count, playedCount: played.count
  };
}

export interface ChatStateFacts {
  chatId: string;
  readThroughAt: Date | null;
  markedUnread: boolean | null;
  markedUnreadAt: Date | null;
  seededUnread: number | null;
  seededUnreadAt: Date | null;
  pinnedAt: Date | null;
  pinObservedAt: Date | null;
  mutedUntil: Date | null;
  muteObservedAt: Date | null;
  archived: boolean | null;
  archiveObservedAt: Date | null;
}

function later(at: Date, previous: Date | null): boolean {
  return previous === null || at > previous;
}

export function mergeChatState(previous: ChatStateFacts | undefined, observation: ChatStateObservation): ChatStateFacts | undefined {
  const current: ChatStateFacts = previous ?? {
    chatId: observation.chatId, readThroughAt: null, markedUnread: null, markedUnreadAt: null,
    seededUnread: null, seededUnreadAt: null, pinnedAt: null, pinObservedAt: null,
    mutedUntil: null, muteObservedAt: null, archived: null, archiveObservedAt: null
  };
  const next = { ...current };
  const at = new Date(observation.at);
  if (observation.readThroughAt !== undefined) {
    const through = new Date(observation.readThroughAt);
    if (later(through, current.readThroughAt)) next.readThroughAt = through;
  }
  if (observation.markedUnread !== undefined && later(at, current.markedUnreadAt)) {
    next.markedUnread = observation.markedUnread;
    next.markedUnreadAt = at;
  }
  if (observation.seededUnread !== undefined && later(at, current.seededUnreadAt)) {
    next.seededUnread = observation.seededUnread;
    next.seededUnreadAt = at;
  }
  if (observation.pinned !== undefined && later(at, current.pinObservedAt) &&
      (!observation.snapshot || current.pinObservedAt === null || observation.pinned !== Boolean(current.pinnedAt))) {
    next.pinnedAt = observation.pinned ? current.pinnedAt ?? at : null;
    next.pinObservedAt = at;
  }
  if (observation.mutedUntil !== undefined && later(at, current.muteObservedAt)) {
    const until = observation.mutedUntil === null ? null : new Date(observation.mutedUntil);
    if (!observation.snapshot || current.muteObservedAt === null || until?.getTime() !== current.mutedUntil?.getTime()) {
      next.mutedUntil = until;
      next.muteObservedAt = at;
    }
  }
  if (observation.archived !== undefined && later(at, current.archiveObservedAt) &&
      (!observation.snapshot || observation.archived !== current.archived)) {
    next.archived = observation.archived;
    next.archiveObservedAt = at;
  }
  return (Object.keys(next) as Array<keyof ChatStateFacts>).some(key => next[key] !== current[key]) ? next : undefined;
}

export class ChatStateStore {
  readonly presence = new ChatPresenceStore(chatId => this.events.publish(chatId, 'presence'));

  onPresence(observation: ChatPresence): void {
    this.presence.observe(observation);
  }

  constructor(
    private readonly db: PrismaClient,
    private readonly bindingId: string,
    private readonly events: Pick<ChatEventPublisher, 'publish'>
  ) {}

  async onMessageStar(star: MessageStar): Promise<void> {
    const changed = await this.db.$executeRaw`INSERT INTO "WaMessageStar"
      ("runtimeBindingId", "chatId", "stanzaId", "fromMe", "starred", "observedAt")
      VALUES (${this.bindingId}, ${star.chatId}, ${star.stanzaId}, ${star.fromMe}, ${star.starred}, ${new Date(star.at)})
      ON CONFLICT ("runtimeBindingId", "chatId", "stanzaId", "fromMe") DO UPDATE
        SET "starred" = EXCLUDED."starred", "observedAt" = EXCLUDED."observedAt"
        WHERE "WaMessageStar"."observedAt" < EXCLUDED."observedAt"`;
    if (changed) this.events.publish(star.chatId, 'message-state');
  }

  async onReceipts(receipts: ChatReceipt[]): Promise<void> {
    const byId = new Map<string, ChatReceipt[]>();
    for (const receipt of receipts) for (const id of new Set(receipt.messageIds)) {
      let events = byId.get(id);
      if (!events) byId.set(id, events = []);
      events.push(receipt);
    }
    await this.writeDelivery(byId);
  }

  async onGroupMessageSent(sent: GroupMessageSent): Promise<void> {
    await this.writeDelivery(new Map([[sent.messageId, []]]), sent);
  }

  private async writeDelivery(byId: Map<string, ChatReceipt[]>, sent?: GroupMessageSent): Promise<void> {
    const ids = [...byId.keys()];
    for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
      const batch = ids.slice(offset, offset + BATCH_SIZE);
      const changed = await this.db.$transaction(async tx => {
        await this.lock(tx);
        const existing = new Map((await tx.waMessageDelivery.findMany({ where: {
          runtimeBindingId: this.bindingId, waMsgId: { in: batch }
        } })).map(row => [row.waMsgId, row]));
        const rows = batch.flatMap(id => {
          const previous = existing.get(id);
          const next = mergeReceipts(previous && { ...previous, recipients: previous.recipients as Recipients }, byId.get(id)!, sent);
          return next ? [{ ...next, waMsgId: id }] : [];
        });
        if (rows.length) await tx.$executeRaw`INSERT INTO "WaMessageDelivery"
          ("runtimeBindingId", "waMsgId", "chatId", "recipientCount", "deliveredAt", "readAt", "playedAt",
           "deliveredCount", "readCount", "playedCount", "recipients")
          VALUES ${Prisma.join(rows.map(row => Prisma.sql`(${this.bindingId}, ${row.waMsgId}, ${row.chatId},
            ${row.recipientCount}, ${row.deliveredAt}, ${row.readAt}, ${row.playedAt},
            ${row.deliveredCount}, ${row.readCount}, ${row.playedCount}, ${JSON.stringify(row.recipients)}::jsonb)`))}
          ON CONFLICT ("runtimeBindingId", "waMsgId") DO UPDATE SET
            "recipientCount" = COALESCE("WaMessageDelivery"."recipientCount", EXCLUDED."recipientCount"),
            "deliveredAt" = EXCLUDED."deliveredAt",
            "readAt" = EXCLUDED."readAt", "playedAt" = EXCLUDED."playedAt",
            "deliveredCount" = EXCLUDED."deliveredCount", "readCount" = EXCLUDED."readCount",
            "playedCount" = EXCLUDED."playedCount", "recipients" = EXCLUDED."recipients"`;
        return new Set(rows.map(row => row.chatId));
      });
      for (const chatId of changed) this.events.publish(chatId, 'receipt');
    }
  }

  async onState(observations: ChatStateObservation[]): Promise<void> {
    for (let offset = 0; offset < observations.length; offset += BATCH_SIZE) {
      const batch = observations.slice(offset, offset + BATCH_SIZE);
      const changed = await this.db.$transaction(async tx => {
        await this.lock(tx);
        const ids = [...new Set(batch.map(row => row.chatId))];
        const existing = new Map<string, ChatStateFacts>((await tx.waChatState.findMany({ where: {
          runtimeBindingId: this.bindingId, chatId: { in: ids }
        } })).map(row => [row.chatId, row]));
        const changes = new Map<string, ChatStateFacts>();
        for (const observation of batch) {
          const next = mergeChatState(existing.get(observation.chatId), observation);
          if (!next) continue;
          existing.set(next.chatId, next);
          changes.set(next.chatId, next);
        }
        const rows = [...changes.values()];
        if (rows.length) await tx.$executeRaw`INSERT INTO "WaChatState"
          ("runtimeBindingId", "chatId", "readThroughAt", "markedUnread", "markedUnreadAt", "seededUnread",
           "seededUnreadAt", "pinnedAt", "pinObservedAt", "mutedUntil", "muteObservedAt", "archived", "archiveObservedAt", "updatedAt")
          VALUES ${Prisma.join(rows.map(row => Prisma.sql`(${this.bindingId}, ${row.chatId}, ${row.readThroughAt},
            ${row.markedUnread}, ${row.markedUnreadAt}, ${row.seededUnread}, ${row.seededUnreadAt}, ${row.pinnedAt},
            ${row.pinObservedAt}, ${row.mutedUntil}, ${row.muteObservedAt}, ${row.archived}, ${row.archiveObservedAt}, CURRENT_TIMESTAMP)`))}
          ON CONFLICT ("runtimeBindingId", "chatId") DO UPDATE SET
            "readThroughAt" = EXCLUDED."readThroughAt", "markedUnread" = EXCLUDED."markedUnread",
            "markedUnreadAt" = EXCLUDED."markedUnreadAt", "seededUnread" = EXCLUDED."seededUnread",
            "seededUnreadAt" = EXCLUDED."seededUnreadAt", "pinnedAt" = EXCLUDED."pinnedAt",
            "pinObservedAt" = EXCLUDED."pinObservedAt", "mutedUntil" = EXCLUDED."mutedUntil",
            "muteObservedAt" = EXCLUDED."muteObservedAt", "archived" = EXCLUDED."archived",
            "archiveObservedAt" = EXCLUDED."archiveObservedAt", "updatedAt" = EXCLUDED."updatedAt"`;
        return rows.map(row => row.chatId);
      });
      for (const chatId of changed) this.events.publish(chatId, 'state');
    }
  }

  async onOrganization(observation: ChatOrganizationAction[] | ChatOrganizationSnapshot): Promise<void> {
    if (!Array.isArray(observation)) {
      if (await writeChatOrganization(this.db, this.bindingId, observation.collection, observation)) {
        this.events.publish('chat-organization', 'state');
      }
      return;
    }
    const favorites = observation.filter(action => action.kind === 'favorites');
    const lists = observation.filter(action => action.kind !== 'favorites');
    for (const [collection, actions] of [['favorites', favorites], ['lists', lists]] as const) {
      if (actions.length && await writeChatOrganization(this.db, this.bindingId, collection, actions)) {
        this.events.publish('chat-organization', 'state');
      }
    }
  }

  async primaryPhoneMessage(message: { chatId: string; fromMe: boolean; fromPrimaryPhone?: boolean | undefined; timestamp: Date }): Promise<void> {
    if (!message.fromMe || !message.fromPrimaryPhone) return;
    const at = message.timestamp.toISOString();
    await this.onState([{ chatId: message.chatId, at, readThroughAt: at, markedUnread: false, fromFullSync: false }]);
  }

  private async lock(tx: Prisma.TransactionClient): Promise<void> {
    // All runtime instances for this binding merge the same rows serially. The lock
    // is released on commit and does not lock or rewrite any archive rows.
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'chat-state:' + this.bindingId}, 0))`;
  }
}

import { activeUnit } from '../units/authority';
import { blockingRestriction } from '../../transport/accountRestrictions';
import { createHash } from 'node:crypto';
import { OutboxDeliveryClass, OutboxStatus, type OutboxMessage, type Prisma, type PrismaClient } from '@prisma/client';
import { RuntimeConfigService } from '../../config/configModel';
import {
  archivedPrivateContactLookup,
  peekPrivateAudience,
  peekUnanswered,
  reservePrivateSend,
  type PrivateMessageSafetyPolicy,
  type PrivateMessageSafetyStore
} from '../../transport/privateMessageSafety';
import { crewMembers } from './crewWork';
import { crewRoleOf, readCrews } from './crewRegistry';

/** Delivery of portable background work by a ready member of the same crew, subject to recipient-wide admission. */
export const CREW_HANDOFF_SUFFIX = ':crew';
/** A handed-off message the worker has not sent within this long goes back to the employer. */
export const CREW_HANDOFF_RECLAIM_MS = 10 * 60_000;
const CREW_CACHE_MS = 30_000;
const POLICY_CACHE_MS = 60_000;
const READY_STATES = new Set(['READY']);

export type CrewRoute =
  | { kind: 'employer' }
  | { kind: 'worker'; workerBindingId: string; outboxId: string };

export interface CrewReservationMarker {
  /** The binding whose budget was reserved; only that binding may skip admission for this row. */
  bindingId: string;
  employerBindingId: string;
  reservedAt: string;
}

type Db = Partial<Pick<PrismaClient, 'unitAuthority'>> & Pick<PrismaClient, 'crewRoster' | 'botSetting' | 'runtimeBinding' | 'runtimeSetting' | 'waMessage' | 'outboxMessage'>;

interface Member { bindingId: string; accountId: string }

export class CrewPrivateDelivery {
  private crewCache: { at: number; workers: Member[] } | undefined;
  private readonly policies = new Map<string, { at: number; policy: PrivateMessageSafetyPolicy }>();

  constructor(private readonly options: {
    db: Db;
    store: PrivateMessageSafetyStore;
    employer: Member;
    wakeWorker: (workerBindingId: string, outboxId: string) => Promise<void>;
    /** When each member could do work at its pace (paceOutlook.ts); the crew's routing reads it (release B). */
    paceOutlook?: import('../../transport/paceOutlook').PaceOutlookReader | undefined;
    /** Crew work onto a member's own job queue, idempotent on the work key (paceEnqueue.ts). */
    paceEnqueue?: import('../../jobs/paceEnqueue').PaceEnqueue | undefined;
    /** A person's saved addresses (persistedPrivateChatAliases): replies and unanswered messages count per person. */
    chatAliases?: ((chatId: string) => Promise<readonly string[]>) | undefined;
    now?: (() => number) | undefined;
  }) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Whether this row may be spread at all: a background, unattached private text. */
  static eligible(row: Pick<OutboxMessage, 'chatId' | 'deliveryClass'>, payload: { kind: string; messageSlot?: unknown }): boolean {
    return payload.kind === 'text' && !payload.messageSlot && row.deliveryClass === OutboxDeliveryClass.BACKGROUND
      && (row.chatId.endsWith('@lid') || row.chatId.endsWith('@s.whatsapp.net') || row.chatId.endsWith('@c.us'));
  }

  /**
   * Picks and reserves the sender for one private message, or returns undefined when nobody in the crew can
   * send it now (the employer then admits it as usual, which holds it). The payload is the employer's, already
   * past its delivery guard.
   */
  async route(row: OutboxMessage, payload: Record<string, unknown>): Promise<CrewRoute | undefined> {
    const guard = payload.deliveryGuard as { unitId?: string } | undefined;
    const scope = guard?.unitId ?? payload.unitId;
    const authority = typeof scope === 'string' && this.options.db.unitAuthority
      ? await this.options.db.unitAuthority.findUnique({ where: { unitId: scope } }) : null;
    if (authority && (!authority.crewId || !activeUnit(authority))) return undefined;
    const workers = await this.shareWorkers(authority?.crewId ?? undefined);
    if (!workers.length) return undefined;
    const now = this.now();
    const employer = this.options.employer;
    const aliases = await (this.options.chatAliases?.(row.chatId) ?? Promise.resolve([row.chatId])).catch(() => [row.chatId]);
    const knownTo = (bindingId: string) => archivedPrivateContactLookup(this.options.db, bindingId, async () => aliases)(row.chatId);
    const employerIsContact = await knownTo(employer.bindingId);
    const audience = await peekPrivateAudience({ store: this.options.store, accountId: employer.accountId, chatId: row.chatId, isContact: employerIsContact, now, aliases });
    // Someone who talks to the employer stays with it (its replies and commands live there).
    if (audience === 'contact' || audience === 'requester') return undefined;

    const contacts = new Set<string>();
    for (const worker of workers) {
      if (await knownTo(worker.bindingId)) contacts.add(worker.bindingId);
    }
    // Messages the person already got from each member without replying (12-09 pace): the member that wrote first
    // stays theirs, and a hand-off can't reset first-contact tracking.
    const unanswered = new Map<string, number>();
    for (const member of [employer, ...workers]) {
      unanswered.set(member.bindingId, await peekUnanswered({ store: this.options.store, accountId: member.accountId, chatId: row.chatId, now, aliases }).catch(() => 0));
    }
    const unansweredTotal = [...unanswered.values()].reduce((sum, count) => sum + count, 0);
    // Keep an established recipient relationship first. Pace only breaks ties between safe senders.
    const starts = new Map(await Promise.all([employer, ...workers].map(async member => {
      const known = member === employer ? employerIsContact : contacts.has(member.bindingId);
      const forecast = await this.options.paceOutlook?.(member.accountId, known ? 'privateKnown' : 'privateNew', 1, now)
        .catch(() => undefined);
      return [member.bindingId, forecast?.startAt ?? now] as const;
    })));
    const order = [employer, ...workers]
      .map((member) => ({ member, contact: contacts.has(member.bindingId), wrote: (unanswered.get(member.bindingId) ?? 0) > 0,
        rank: rendezvous(row.chatId, member.bindingId) }))
      .sort((a, b) => Number(b.contact) - Number(a.contact) || Number(b.wrote) - Number(a.wrote) || starts.get(a.member.bindingId)! - starts.get(b.member.bindingId)! || b.rank.localeCompare(a.rank));
    for (const { member, contact } of order) {
      const reserved = await reservePrivateSend({
        store: this.options.store, accountId: member.accountId, chatId: row.chatId, isContact: member === employer ? employerIsContact : contact,
        now, policy: await this.policyFor(member.accountId), newcomer: audience === 'newcomer',
        unansweredElsewhere: unansweredTotal - (unanswered.get(member.bindingId) ?? 0), aliases
      }).catch(() => undefined);
      if (!reserved) continue;
      if (member === employer) return { kind: 'employer' };
      const outboxId = await this.handOff(row, payload, member, now);
      return { kind: 'worker', workerBindingId: member.bindingId, outboxId };
    }
    return undefined;
  }

  /**
   * The employer and its ready "private messages" workers with their limits, for an estimate
   * (privateDeliveryEstimate). The employer comes first.
   */
  async membersForEstimate(): Promise<Array<Member & { policy: PrivateMessageSafetyPolicy }>> {
    const members = [this.options.employer, ...await this.shareWorkers()];
    return Promise.all(members.map(async (member) => ({ ...member, policy: await this.policyFor(member.accountId) })));
  }

  /** Handed-off messages a worker didn't pick up in time (stopped, unlinked) come back to the employer; returns their ids. */
  async reclaimStale(): Promise<string[]> {
    const cutoff = new Date(this.now() - CREW_HANDOFF_RECLAIM_MS);
    const stale = await this.options.db.outboxMessage.findMany({
      // Only rows the worker never claimed: a claimed row may be mid-send, and a second send would duplicate it.
      where: { dedupeKey: { endsWith: CREW_HANDOFF_SUFFIX }, status: OutboxStatus.PENDING, attempts: 0, createdAt: { lt: cutoff },
        payloadJson: { path: ['crewReservation', 'employerBindingId'], equals: this.options.employer.bindingId } },
      select: { id: true, dedupeKey: true }
    });
    const reclaimed: string[] = [];
    for (const handoff of stale) {
      const originalKey = handoff.dedupeKey.slice(0, -CREW_HANDOFF_SUFFIX.length);
      const original = await this.options.db.outboxMessage.findUnique({ where: { dedupeKey: originalKey }, select: { id: true } });
      if (!original) continue;
      const taken = await this.options.db.outboxMessage.updateMany({
        where: { id: handoff.id, status: OutboxStatus.PENDING, attempts: 0 },
        data: { status: OutboxStatus.FAILED, nextAttemptAt: null, lastError: 'Not sent by the crew worker in time; back with the employer.' }
      });
      if (taken.count !== 1) continue;
      await this.options.db.outboxMessage.update({ where: { id: original.id },
        data: { status: OutboxStatus.RETRYING, nextAttemptAt: new Date(this.now()), lastError: null, sentAt: null } });
      reclaimed.push(original.id);
    }
    return reclaimed;
  }

  private async handOff(row: OutboxMessage, payload: Record<string, unknown>, worker: Member, now: number): Promise<string> {
    const { deliveryGuard: _checkedByEmployer, ...rest } = payload;
    const crewReservation: CrewReservationMarker = { bindingId: worker.bindingId, employerBindingId: this.options.employer.bindingId, reservedAt: new Date(now).toISOString() };
    const handoff = await this.options.db.outboxMessage.upsert({
      where: { dedupeKey: row.dedupeKey + CREW_HANDOFF_SUFFIX },
      create: { runtimeBindingId: worker.bindingId, dedupeKey: row.dedupeKey + CREW_HANDOFF_SUFFIX, chatId: row.chatId,
        payloadJson: { ...rest, crewReservation } as unknown as Prisma.InputJsonValue, deliveryClass: row.deliveryClass, status: OutboxStatus.PENDING },
      update: {}
    });
    await this.options.wakeWorker(worker.bindingId, handoff.id).catch(() => undefined);
    return handoff.id;
  }

  private async shareWorkers(crewId?: string): Promise<Member[]> {
    const now = this.now();
    if (!crewId && this.crewCache && now - this.crewCache.at < CREW_CACHE_MS) return this.crewCache.workers;
    const document = await readCrews(this.options.db);
    const membership = crewRoleOf(document, this.options.employer.bindingId, crewId);

    const ids = membership ? crewMembers(membership.crew).filter(id => id !== this.options.employer.bindingId && (id === membership.crew.employerBindingId || membership.crew.workers.some(worker => worker.bindingId === id && worker.duties.includes('privateMessages')))) : [];
    const bindings = ids.length ? await this.options.db.runtimeBinding.findMany({
      where: { id: { in: ids }, desiredRunning: true },
      select: { id: true, whatsAppAccountId: true, whatsAppSession: { select: { state: true } }, account: { select: { retiredAt: true, restrictions: true } } }
    }) : [];
    const workers = bindings.filter((binding) => !binding.account?.retiredAt && !blockingRestriction(binding.account?.restrictions ?? []) && READY_STATES.has(String(binding.whatsAppSession?.state)))
      .map((binding) => ({ bindingId: binding.id, accountId: binding.whatsAppAccountId }));
    if (!crewId) this.crewCache = { at: now, workers };
    return workers;
  }

  private async policyFor(accountId: string): Promise<PrivateMessageSafetyPolicy> {
    const cached = this.policies.get(accountId);
    if (cached && this.now() - cached.at < POLICY_CACHE_MS) return cached.policy;
    const policy = await new RuntimeConfigService(this.options.db as unknown as PrismaClient, accountId).privateMessageSafetyPolicy();
    this.policies.set(accountId, { at: this.now(), policy });
    return policy;
  }
}

/** Highest-random-weight order: stable per recipient, and only that member's share moves when one leaves. */
export function rendezvous(chatId: string, bindingId: string): string {
  return createHash('sha256').update(`${chatId}\u0000${bindingId}`).digest('hex');
}

/** How long after a crew hand-off the worker still treats the person's private chat as the employer's (Bot Profiles v2). */
export const CREW_HANDOFF_CONTEXT_MS = 14 * 24 * 60 * 60_000;

/**
 * The employer this worker most recently sent a handed-off private message to the person for, within
 * CREW_HANDOFF_CONTEXT_MS; null when there is none. The person's chats are their identity's wid and aliases (phone
 * number and @lid).
 */
export function crewHandOffEmployer(
  db: Pick<PrismaClient, 'outboxMessage'>,
  identities: Pick<import('../../identity/identityAddressService').IdentityAddressService, 'privateArchiveChatIds'>,
  workerBindingId: string,
  now: () => number = Date.now
) {
  return async (identityId: string): Promise<string | null> => {
    const chats = await identities.privateArchiveChatIds(identityId);
    if (!chats.length) return null;
    const row = await db.outboxMessage.findFirst({
      where: { runtimeBindingId: workerBindingId, chatId: { in: chats }, dedupeKey: { endsWith: CREW_HANDOFF_SUFFIX },
        status: OutboxStatus.SENT, createdAt: { gte: new Date(now() - CREW_HANDOFF_CONTEXT_MS) } },
      orderBy: { createdAt: 'desc' },
      select: { payloadJson: true }
    });
    const marker = (row?.payloadJson as { crewReservation?: Partial<CrewReservationMarker> } | null | undefined)?.crewReservation;
    return typeof marker?.employerBindingId === 'string' ? marker.employerBindingId : null;
  };
}

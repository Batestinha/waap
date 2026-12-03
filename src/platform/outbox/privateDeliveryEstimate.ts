import { OutboxStatus, type PrismaClient } from '@prisma/client';
import type { PluginPrivateDeliveryEstimate, PrivateDeliveryEstimate } from '../../../packages/plugin-sdk/src/private-delivery';
import { rendezvous } from '../governance/crews/crewPrivateDelivery';
import { forecastPrivateDeliveries, type ForecastMember } from '../transport/privateDeliveryForecast';
import {
  privateSendTargetChatId,
  type PrivateMessageSafetyPolicy,
  type PrivateMessageSafetyState,
  type PrivateMessageSafetyStore
} from '../transport/privateMessageSafety';

const MAX_RECIPIENTS = 500;
const MAX_MESSAGES = 10;
const MAX_QUEUED = 2_000;
const HORIZON_MS = 7 * 24 * 60 * 60_000;
const PRIVATE_SUFFIXES = ['@s.whatsapp.net', '@lid', '@c.us'];

export interface EstimateMember { bindingId: string; accountId: string; policy: PrivateMessageSafetyPolicy }

/**
 * Core API 0.3.61: how long private messages to these people would take under this bot's private-message
 * limits (its crew included), after what already waits on it. Read-only: the limits' state is copied, never
 * changed, and nothing is reserved. "Contacted the bot" is the limits' own notion: the person sent this
 * binding a private message at least once (archivedPrivateContactLookup).
 */
export function createPrivateDeliveryEstimate(input: {
  db: Pick<PrismaClient, 'outboxMessage' | 'waMessage'>;
  store: PrivateMessageSafetyStore;
  runtimeBindingId: string;
  /** The employer (this binding) first, then its ready "private messages" workers. */
  members: () => Promise<EstimateMember[]>;
  enabledFor: (scopeId: string) => Promise<boolean>;
  now?: (() => number) | undefined;
}): PluginPrivateDeliveryEstimate {
  return async (scopeId, requested) => {
    if (requested.length > MAX_RECIPIENTS) throw new Error(`privateDeliveryEstimate accepts at most ${MAX_RECIPIENTS} recipients.`);
    const recipients = requested.map((recipient) => {
      const chatId = privateSendTargetChatId('sendText', [recipient.chatId]);
      if (!chatId) throw new Error(`privateDeliveryEstimate: ${String(recipient.chatId)} is not a private chat.`);
      const messages = recipient.messages ?? 1;
      if (!Number.isInteger(messages) || messages < 1 || messages > MAX_MESSAGES) {
        throw new Error(`privateDeliveryEstimate: messages must be a whole number from 1 to ${MAX_MESSAGES}.`);
      }
      return { chatId, messages };
    });
    if (!await input.enabledFor(scopeId)) throw new Error('privateDeliveryEstimate: the plugin is not enabled in this scope.');
    const now = input.now?.() ?? Date.now();
    const members = await input.members();
    if (members[0]?.bindingId !== input.runtimeBindingId) throw new Error('privateDeliveryEstimate: the sending bot must come first.');

    const queuedRows = await input.db.outboxMessage.findMany({
      where: { runtimeBindingId: input.runtimeBindingId, status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] },
        OR: PRIVATE_SUFFIXES.map((suffix) => ({ chatId: { endsWith: suffix } })) },
      select: { chatId: true, nextAttemptAt: true },
      orderBy: { createdAt: 'asc' },
      take: MAX_QUEUED
    });
    const chatIds = [...new Set([...recipients.map((recipient) => recipient.chatId), ...queuedRows.map((row) => row.chatId)])];
    const wrote = chatIds.length ? await input.db.waMessage.findMany({
      where: { runtimeBindingId: { in: members.map((member) => member.bindingId) }, chatId: { in: chatIds }, fromMe: false },
      distinct: ['runtimeBindingId', 'chatId'],
      select: { runtimeBindingId: true, chatId: true }
    }) : [];
    const contacts = new Set(wrote.map((row) => `${row.runtimeBindingId}\u0000${row.chatId}`));
    const states = await Promise.all(members.map((member) => input.store.update(member.accountId,
      (state: PrivateMessageSafetyState) => ({ state, result: structuredClone(state) }))));
    const forecastMembers: ForecastMember[] = members.map((member, index) => ({
      id: member.bindingId, state: states[index]!, policy: member.policy,
      isContact: (chatId) => contacts.has(`${member.bindingId}\u0000${chatId}`)
    }));

    const forecast = forecastPrivateDeliveries({
      members: forecastMembers,
      queued: queuedRows.map((row) => ({ chatId: row.chatId, messages: 1, notBefore: row.nextAttemptAt?.getTime() })),
      recipients,
      now,
      horizonMs: HORIZON_MS,
      // As CrewPrivateDelivery routes: a worker the person wrote to first, then a stable order per recipient.
      memberOrder: (chatId, workers) => [...workers].sort((a, b) => Number(b.isContact(chatId)) - Number(a.isContact(chatId))
        || rendezvous(chatId, b.id).localeCompare(rendezvous(chatId, a.id)))
    });
    const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());
    const employer = forecastMembers[0]!;
    const result: PrivateDeliveryEstimate = {
      estimatedAt: new Date(now).toISOString(),
      recipients: forecast.recipients.map((entry) => ({ chatId: entry.chatId, contactedBot: employer.isContact(entry.chatId), deliveredBy: iso(entry.deliveredAt) })),
      neverContactedBot: new Set(recipients.map((recipient) => recipient.chatId).filter((chatId) => !employer.isContact(chatId))).size,
      allDeliveredBy: forecast.recipients.some((entry) => entry.deliveredAt === null) ? null
        : iso(Math.max(now, ...forecast.recipients.map((entry) => entry.deliveredAt!))),
      queuedAhead: queuedRows.length,
      horizonEnd: new Date(forecast.horizonEnd).toISOString(),
      ...(forecast.pausedUntil !== undefined ? { pausedUntil: new Date(forecast.pausedUntil).toISOString() } : {})
    };
    return result;
  };
}

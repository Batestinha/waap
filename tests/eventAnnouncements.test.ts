import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { EventAnnouncements, renderCard } from '../src/adminBot/flows/eventAnnouncements';
import { DEFAULT_NATIVE_CONTROL_POLICY } from '../src/platform/whatsappControls/nativeControlPolicy';
import { TransportCapabilityError } from '../src/platform/transport/router';
import { TransportDeliveryError } from '../src/platform/transport/transportErrors';
import type { EventAnnouncementInput } from '../packages/plugin-sdk/src/flow-engine';
import { MockTransportAdapter } from './support/transportTypes';
import type { TransportAdapter } from '../src/platform/transport/transportTypes';

type Send<K extends 'sendText' | 'sendScheduledEvent' | 'sendNativeWebMessage'> = Parameters<NonNullable<TransportAdapter[K]>>;

const t = (key: string, params: Record<string, unknown> = {}) => ({
  'core.event.announcement.dateLocale': 'en-GB',
  'core.event.announcement.when': 'When: {when}',
  'core.event.announcement.range': '{start} to {end}',
  'core.event.announcement.where': 'Where: {location}',
  'core.event.announcement.updated': 'Event updated:',
  'core.event.announcement.cancelled': 'Event cancelled: {name}'
} as Record<string, string>)[key]?.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name])) ?? key;

describe('event cards as text', () => {
  it('shows the times in the given time zone and language', () => {
    const text = renderCard(t, { name: 'Sintra climb', startsAt: '2026-12-12T09:00:00Z', endsAt: '2026-12-12T17:00:00Z',
      timezone: 'Europe/Lisbon', location: 'Pedra Amarela', description: 'Bring a helmet.' });
    expect(text).toMatch(/^\*Sintra climb\*\nWhen: Saturday,? 12 December 2026(,| at) 09:00 to Saturday,? 12 December 2026(,| at) 17:00\nWhere: Pedra Amarela\n\nBring a helmet\.$/);
    const pt = renderCard((key, params) => key === 'core.event.announcement.dateLocale' ? 'pt-PT' : t(key, params), {
      name: 'Escalada', startsAt: '2026-07-01T08:00:00Z', timezone: 'Europe/Lisbon' });
    expect(pt).toContain('09:00');
    expect(renderCard((key, params) => key === 'core.event.announcement.dateLocale' ? 'not a locale!' : t(key, params),
      { name: 'Fallbacks', startsAt: '2026-07-01T08:00:00Z', timezone: 'Nowhere/Invalid' })).toContain('08:00');
  });
});

describe.skipIf(!process.env.WABP_NATIVE_TEST_DATABASE_URL)('declared event announcements in PostgreSQL', () => {
  const db = new PrismaClient({ datasourceUrl: process.env.WABP_NATIVE_TEST_DATABASE_URL! });
  const binding = 'announce-' + randomUUID();
  const owner = 'fixture.events';
  const unitId = binding;
  const chat = '120363000000033333@g.us';
  const other = '120363000000044444@g.us';
  let controls = DEFAULT_NATIVE_CONTROL_POLICY;
  const queued: string[] = [];
  const transport = Object.assign(new MockTransportAdapter(), {
    sendText: vi.fn(async (...[dest]: Send<'sendText'>) => ({ messageId: 'true_' + dest + '_' + randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase() })),
    sendScheduledEvent: vi.fn(async (...[dest]: Send<'sendScheduledEvent'>) => ({ messageId: 'true_' + dest + '_CARD' + randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase() })),
    sendNativeWebMessage: vi.fn(async (...[dest]: Send<'sendNativeWebMessage'>) => ({ messageId: 'true_' + dest + '_EDIT' }))
  });
  const service = new EventAnnouncements({
    db, runtimeBindingId: binding, t: t as never,
    nativeControls: async () => controls,
    enqueueSync: async (eventId, reason) => { queued.push(eventId + ':' + reason); }
  });
  const input = (eventKey: string, change: Partial<EventAnnouncementInput['card']> = {}): EventAnnouncementInput => ({
    unitId, eventKey, groupWid: chat,
    card: { name: 'Sintra climb', startsAt: '2026-12-12T09:00:00Z', endsAt: '2026-12-12T17:00:00Z', location: 'Pedra Amarela',
      call: 'voice', allowGuests: true, ...change },
    extras: [{ text: 'Organised by @Ana', mentionedWids: ['12025550100@c.us'] }, { text: 'Join the group: https://chat.whatsapp.com/x' }]
  });
  const row = (eventKey: string) => db.flowNativeEvent.findUniqueOrThrow({
    where: { binding_owner_unitId_eventKey: { binding, owner, unitId, eventKey } } });

  beforeAll(async () => {
    await db.whatsAppAccount.create({ data: { id: binding, displayName: binding } });
    await db.whatsAppSession.create({ data: { id: binding, whatsAppAccountId: binding, localAuthPath: binding } });
    await db.runtimeBinding.create({ data: { id: binding, whatsAppAccountId: binding, whatsAppSessionId: binding } });
    await db.botProfile.create({ data: { id: unitId, kind: 'GROUP_BUNDLE', whatsAppAccountId: binding, name: unitId } });
    await db.bot.create({ data: { id: binding, name: binding, whatsAppAccountId: binding } });
    await db.unit.create({ data: { id: unitId, kind: 'COMMUNITY', name: unitId, rootChatId: chat,
      chats: { create: [{ chatId: chat, origin: 'ROOT' }, { chatId: other, origin: 'GOVERNOR_DERIVED' }] } } });
    await db.unitProfile.create({ data: { unitId, profileId: unitId } });
    await db.unitAuthority.create({ data: { unitId, soloBotId: binding, defaultProfileId: unitId } });
    for (const [id, address] of [[binding, chat], [binding + '-other', other]] as const)
      await db.groupRegistry.create({ data: { id, runtimeBindingId: binding, chatId: address, displayName: id,
        enrollmentStatus: 'ENROLLED' } });
  });
  beforeEach(() => {
    controls = DEFAULT_NATIVE_CONTROL_POLICY;
    queued.length = 0;
    transport.sendText.mockClear();
    transport.sendScheduledEvent.mockClear();
    transport.sendNativeWebMessage.mockClear();
  });
  afterAll(async () => {
    await db.flowNativeEvent.deleteMany({ where: { binding } });
    await db.jobRecord.deleteMany({ where: { type: 'whatsapp.native.intent.v1', payloadJson: { path: ['binding'], equals: binding } } });
    await db.unitAuthority.delete({ where: { unitId } });
    await db.bot.delete({ where: { id: binding } });
    await db.whatsAppAccount.delete({ where: { id: binding } });
    await db.$disconnect();
  });

  it('posts the card once, then the extras as replies to it, and a repeated call changes nothing', async () => {
    expect(await service.declare(owner, input('card'))).toMatchObject({ eventKey: 'card', state: 'pending' });
    const { id } = await row('card');
    expect(queued).toEqual([id + ':r1']);
    await service.sync(id, transport);
    expect(transport.sendScheduledEvent).toHaveBeenCalledTimes(1);
    expect(transport.sendScheduledEvent.mock.calls[0]![1]).toMatchObject({ title: 'Sintra climb', call: 'voice',
      extraGuestsAllowed: true, location: 'Pedra Amarela' });
    const card = (await row('card')).messageId!;
    expect(transport.sendText.mock.calls.map((call) => [call[1], call[2]?.quotedMessageId, call[2]?.mentionedWids])).toEqual([
      ['Organised by @Ana', card, ['12025550100@c.us']],
      ['Join the group: https://chat.whatsapp.com/x', card, undefined]
    ]);
    expect(await row('card')).toMatchObject({ stanzaId: expect.stringMatching(/^CARD/), revision: 1, publishedRevision: 1, lastError: null });
    expect(await service.status(owner, unitId, 'card')).toMatchObject({ state: 'published', presentation: 'card' });

    queued.length = 0;
    expect(await service.declare(owner, input('card'))).toMatchObject({ state: 'published' });
    // Left out, the extras given first are kept: still nothing to do.
    const { extras: _extras, ...withoutExtras } = input('card');
    expect(await service.declare(owner, withoutExtras)).toMatchObject({ state: 'published' });
    await service.sync(id, transport);
    expect(queued).toEqual([]);
    expect(transport.sendScheduledEvent).toHaveBeenCalledTimes(1);
    expect(transport.sendText).toHaveBeenCalledTimes(2);
  });

  it('edits the card after a change, then cancels it; a cancelled event is never announced again', async () => {
    const { id } = await row('card');
    await service.declare(owner, input('card', { name: 'Sintra climb, moved', call: undefined, startsAt: '2026-12-13T09:00:00Z', endsAt: '2026-12-13T17:00:00Z' }));
    expect(queued).toEqual([id + ':r2']);
    await service.sync(id, transport);
    expect(transport.sendNativeWebMessage).toHaveBeenCalledTimes(1);
    expect(transport.sendNativeWebMessage.mock.calls[0]![1]).toMatchObject({ kind: 'event.edit', title: 'Sintra climb, moved',
      startsAt: '2026-12-13T09:00:00.000Z', call: 'none', extraGuestsAllowed: true });
    expect(transport.sendText).not.toHaveBeenCalled();

    await service.cancel(owner, unitId, 'card');
    await service.sync(id, transport);
    expect(transport.sendNativeWebMessage.mock.calls[1]![1]).toMatchObject({ kind: 'event.cancel' });
    expect(await row('card')).toMatchObject({ cancelled: true });
    expect(await service.status(owner, unitId, 'card')).toMatchObject({ state: 'cancelled' });
    await expect(service.declare(owner, input('card'))).rejects.toThrow(/cancelled/);
  });

  it('announces as text when event cards are off: the plugin\'s whole message, and replies for changes and cancelling', async () => {
    controls = { ...DEFAULT_NATIVE_CONTROL_POLICY, event: false };
    await service.declare(owner, { ...input('text'), fallback: { text: 'Sintra climb on Saturday. Organised by @Ana', mentionedWids: ['12025550100@c.us'] } });
    const { id } = await row('text');
    await service.sync(id, transport);
    expect(transport.sendScheduledEvent).not.toHaveBeenCalled();
    expect(transport.sendText).toHaveBeenCalledTimes(1);
    expect(transport.sendText.mock.calls[0]![2]).toMatchObject({ mentionedWids: ['12025550100@c.us'], idempotencyKey: `event-announcement:${id}:text` });
    const announcement = (await row('text')).messageId!;
    expect(await service.status(owner, unitId, 'text')).toMatchObject({ state: 'published', presentation: 'text' });

    await service.declare(owner, { ...input('text', { location: 'Penedo da Amizade' }), fallback: { text: 'Sintra climb on Saturday. Organised by @Ana' } });
    await service.sync(id, transport);
    expect(transport.sendText.mock.calls[1]![1]).toMatch(/^Event updated:\n\n\*Sintra climb\*\nWhen: .*\nWhere: Penedo da Amizade$/);
    expect(transport.sendText.mock.calls[1]![2]).toMatchObject({ quotedMessageId: announcement });

    await service.cancel(owner, unitId, 'text');
    await service.sync(id, transport);
    expect(transport.sendText.mock.calls[2]![1]).toBe('Event cancelled: Sintra climb');
    expect(transport.sendNativeWebMessage).not.toHaveBeenCalled();
  });

  it('falls back to text with the extras when WhatsApp refuses the card', async () => {
    transport.sendScheduledEvent.mockRejectedValueOnce(new TransportCapabilityError('sendScheduledEvent' as never, []));
    await service.declare(owner, input('refused'));
    const { id } = await row('refused');
    await service.sync(id, transport);
    expect(transport.sendText.mock.calls.map((call) => call[1])).toEqual([
      expect.stringMatching(/^\*Sintra climb\*\nWhen: .* to .*\nWhere: Pedra Amarela$/),
      'Organised by @Ana',
      'Join the group: https://chat.whatsapp.com/x'
    ]);
    expect(await service.status(owner, unitId, 'refused')).toMatchObject({ presentation: 'text' });
  });

  it('retries a card that provably wasn\'t sent, sending it exactly once', async () => {
    transport.sendScheduledEvent.mockRejectedValueOnce(new TransportDeliveryError('Held by pacing', 'not_sent', 'send_constraint_expired'));
    await service.declare(owner, input('retry'));
    const { id } = await row('retry');
    await expect(service.sync(id, transport)).rejects.toThrow('Held by pacing');
    expect(await row('retry')).toMatchObject({ lastError: 'Held by pacing', publishedRevision: 0, messageId: null });
    expect(await service.pendingIds()).toContain(id);
    await service.sync(id, transport);
    await service.sync(id, transport);
    expect(transport.sendScheduledEvent).toHaveBeenCalledTimes(2);
    expect(transport.sendText).toHaveBeenCalledTimes(2);
    expect(await service.pendingIds()).not.toContain(id);
  });

  it('announces as text once a card whose outcome is unknown has stayed unknown for 15 minutes', async () => {
    transport.sendScheduledEvent.mockRejectedValueOnce(new Error('socket hang up'));
    await service.declare(owner, input('unknown'));
    const { id } = await row('unknown');
    await expect(service.sync(id, transport)).rejects.toThrow('socket hang up');
    await expect(service.sync(id, transport)).rejects.toThrow(/unknown/);
    expect(transport.sendScheduledEvent).toHaveBeenCalledTimes(1);
    await db.$executeRaw`UPDATE "JobRecord" SET "updatedAt" = now() - interval '20 minutes'
      WHERE "type" = 'whatsapp.native.intent.v1' AND "status" = 'FAILED' AND "payloadJson"->>'binding' = ${binding}`;
    await service.sync(id, transport);
    expect(transport.sendScheduledEvent).toHaveBeenCalledTimes(1);
    expect(transport.sendText.mock.calls[0]![1]).toMatch(/^\*Sintra climb\*/);
    expect(await service.status(owner, unitId, 'unknown')).toMatchObject({ state: 'published', presentation: 'text' });
  });

  it('refuses groups outside the scope and moving an announced event', async () => {
    await expect(service.declare(owner, { ...input('elsewhere'), groupWid: '120363000000000099@g.us' })).rejects.toThrow(/enrolled group/);
    await expect(service.declare(owner, { ...input('card'), groupWid: other })).rejects.toThrow();
    await expect(service.declare(owner, { ...input('bad', { endsAt: '2026-12-12T08:00:00Z' }) })).rejects.toThrow(/end after/);
    expect(await service.cancel(owner, unitId, 'never')).toEqual({ eventKey: 'never', state: 'cancelled' });
    expect(await service.status(owner, unitId, 'never')).toBeUndefined();
  });
});

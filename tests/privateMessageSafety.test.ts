import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import { describe, expect, it, vi } from 'vitest';
import { transportCapabilitySet } from '../src/platform/transport/capabilities';
import { TransportRateLimitError } from '../src/platform/transport/transportErrors';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  MemoryPrivateMessageSafetyStore,
  PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES,
  PrivateMessageHeldError,
  PrivateMessageSafety,
  RedisPrivateMessageSafetyStore,
  archivedPrivateContactLookup,
  decidePrivateMessage,
  peekPrivateAudience,
  peekUnanswered,
  persistedPrivateChatAliases,
  emptyPrivateMessageSafetyState,
  markPrivateNewcomer,
  markPrivateRequester,
  notePrivateThrottle,
  privateSendTargetChatId,
  hostAuthenticationCodeSend,
  crewReservedPrivateSend,
  type PrivateMessageSafetyState
} from '../src/platform/transport/privateMessageSafety';
import { privateMessageSafetyPolicyFromSetting } from '../src/platform/config/configModel';
import { MockTransportAdapter } from './support/transportTypes';
import { createTestPacedTransport } from './support/pacedTransport';

const policy = DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-11-30T12:00:00Z');

function step(state: PrivateMessageSafetyState, chatId: string, now: number, isContact = false) {
  return decidePrivateMessage(state, { chatId, isContact, now, jitterMs: 0, policy });
}

describe('private message safety decisions', () => {
  it('lets three people who never wrote go at least 10 minutes apart, then one new person per 90 minutes', () => {
    let state = emptyPrivateMessageSafetyState();
    const first = step(state, 'a@lid', T0);
    expect(first.outcome).toEqual({ kind: 'send', audience: 'first-contact' });
    state = first.state;
    expect(step(state, 'b@lid', T0 + 5 * MINUTE).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + 10 * MINUTE, reason: 'new-person-pace', audience: 'first-contact' });
    state = step(state, 'b@lid', T0 + 10 * MINUTE).state;
    state = step(state, 'c@lid', T0 + 20 * MINUTE).state;
    expect(Object.keys(state.unanswered ?? {})).toEqual(['a@lid', 'b@lid', 'c@lid']);
    expect(step(state, 'd@lid', T0 + 30 * MINUTE).outcome).toMatchObject({ kind: 'wait', reason: 'new-person-pace' });
    expect(step(state, 'd@lid', T0 + 91 * MINUTE).outcome.kind).toBe('send');
  });

  it('holds a second message to someone who never wrote until they reply', () => {
    const state = step(emptyPrivateMessageSafetyState(), 'a@lid', T0).state;
    expect(step(state, 'a@lid', T0 + 5_000).outcome)
      .toEqual({ kind: 'hold', untilMs: Number.POSITIVE_INFINITY, reason: 'awaiting-reply', audience: 'first-contact' });
    expect(step(state, 'a@lid', T0 + 5_000, true).outcome).toEqual({ kind: 'send', audience: 'contact' });
  });

  it('counts a person\'s phone number and @lid as one person (12-09 fix)', () => {
    const aliases = ['p@s.whatsapp.net', 'p@lid'];
    const first = decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: 'p@s.whatsapp.net', isContact: false, now: T0, jitterMs: 0, policy, aliases });
    expect(first.outcome).toEqual({ kind: 'send', audience: 'first-contact' });
    // The second message, to their other address, still waits for their reply.
    expect(decidePrivateMessage(first.state, { chatId: 'p@lid', isContact: false, now: T0 + MINUTE, jitterMs: 0, policy, aliases }).outcome)
      .toMatchObject({ kind: 'hold', reason: 'awaiting-reply' });
    // Without the aliases the two addresses were two people.
    expect(step(first.state, 'p@lid', T0 + 11 * MINUTE).outcome.kind).toBe('send');
    const requester = markPrivateRequester(emptyPrivateMessageSafetyState(), 'q@lid', T0, policy);
    expect(decidePrivateMessage(requester, { chatId: 'q@s.whatsapp.net', isContact: false, now: T0, jitterMs: 0, policy, aliases: ['q@s.whatsapp.net', 'q@lid'] }).outcome)
      .toEqual({ kind: 'send', audience: 'requester' });
  });

  it('holds people who wrote privately only to the pace, and waits out the gap inline', () => {
    let state = emptyPrivateMessageSafetyState();
    for (let index = 0; index < policy.privateBurst; index += 1) {
      const decided = step(state, `contact-${index}@lid`, T0 + index * policy.privateSpacingMs, true);
      expect(decided.outcome).toEqual({ kind: 'send', audience: 'contact' });
      state = decided.state;
    }
    const last = T0 + (policy.privateBurst - 1) * policy.privateSpacingMs;
    expect(step(state, 'contact-0@lid', last + 500, true).outcome)
      .toEqual({ kind: 'wait', untilMs: last + policy.privateSpacingMs, reason: 'spacing', audience: 'contact' });
  });

  it('treats a recent requester as someone who never wrote, routed as a requester', () => {
    let state = markPrivateRequester(emptyPrivateMessageSafetyState(), 'r@lid', T0, policy);
    const answered = step(state, 'r@lid', T0);
    expect(answered.outcome).toEqual({ kind: 'send', audience: 'requester' });
    state = answered.state;
    expect(step(state, 'r@lid', T0 + MINUTE).outcome).toMatchObject({ kind: 'hold', reason: 'awaiting-reply', audience: 'requester' });
    expect(step(state, 'r@lid', T0 + 7 * HOUR).outcome.audience).toBe('first-contact');
  });

  it('welcomes newcomers at the same pace as anyone new', () => {
    let state = emptyPrivateMessageSafetyState();
    for (let index = 0; index < 5; index += 1) state = markPrivateNewcomer(state, `new-${index}@lid`, T0, policy);
    let sent = 0;
    for (let index = 0; index < 5; index += 1) {
      const decided = step(state, `new-${index}@lid`, T0 + index * policy.newPersonSpacingMs);
      if (decided.outcome.kind === 'send') { sent += 1; state = decided.state; expect(decided.outcome.audience).toBe('newcomer'); }
      else expect(decided.outcome).toMatchObject({ kind: 'wait', reason: 'new-person-pace', audience: 'newcomer' });
    }
    expect(sent).toBe(policy.newPersonBurst);
  });

  it('keeps the throttle pause and the window for newcomers', () => {
    let state = markPrivateNewcomer(emptyPrivateMessageSafetyState(), 'new@lid', T0, policy);
    state = notePrivateThrottle(state, T0, policy);
    expect(step(state, 'new@lid', T0 + MINUTE).outcome).toMatchObject({ kind: 'hold', reason: 'throttle-pause', audience: 'newcomer' });
    const later = markPrivateNewcomer(emptyPrivateMessageSafetyState(), 'late@lid', T0, policy);
    expect(step(later, 'late@lid', T0 + policy.newcomerWindowMs + MINUTE).outcome).toMatchObject({ audience: 'first-contact' });
  });

  it('reads stored state written before newcomers existed', () => {
    const old = { v: 1, newChatSends: [], firstContacts: [], recipientSends: {}, requesters: {} } as unknown as PrivateMessageSafetyState;
    expect(step(old, 'someone@lid', T0).outcome).toEqual({ kind: 'send', audience: 'first-contact' });
  });

  it('pauses people who never wrote after WhatsApp throttles, doubling on a streak, and leaves contacts alone', () => {
    let state = notePrivateThrottle(emptyPrivateMessageSafetyState(), T0, policy);
    expect(step(state, 'a@lid', T0 + HOUR).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + 6 * HOUR, reason: 'throttle-pause', audience: 'first-contact' });
    expect(step(state, 'friend@lid', T0 + HOUR, true).outcome.kind).toBe('send');
    state = notePrivateThrottle(state, T0 + 2 * HOUR, policy);
    expect(state.pauseUntil).toBe(T0 + 14 * HOUR);
  });

  it('stops new people entirely when their burst is zero', () => {
    const none = { ...policy, newPersonBurst: 0 };
    expect(decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: 'a@lid', isContact: false, now: T0, jitterMs: 0, policy: none }).outcome)
      .toMatchObject({ kind: 'hold', reason: 'new-people-stopped' });
  });

  it('targets only new private messages', () => {
    expect(privateSendTargetChatId('sendText', ['person@lid', 'hi'])).toBe('person@lid');
    expect(privateSendTargetChatId('sendMedia', ['351910000000@s.whatsapp.net'])).toBe('351910000000@s.whatsapp.net');
    expect(privateSendTargetChatId('sendText', ['group@g.us', 'hi'])).toBeUndefined();
    expect(privateSendTargetChatId('sendText', ['status@broadcast', 'hi'])).toBeUndefined();
    expect(privateSendTargetChatId('sendText', ['1234@newsletter', 'hi'])).toBeUndefined();
    expect(privateSendTargetChatId('editMessage', ['person@lid'])).toBeUndefined();
  });

  it('keeps the presets slower than the default and refuses settings outside the hard bounds', () => {
    expect(PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES.cautious.newPersonIntervalMs).toBeGreaterThan(policy.newPersonIntervalMs);
    expect(PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES['extra-cautious'].newPersonBurst).toBe(1);
    expect(privateMessageSafetyPolicyFromSetting(undefined)).toEqual(policy);
    // A policy saved before the pace (12-09) takes the pace of the preset its first-contact limit matches.
    const extra = PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES['extra-cautious'];
    expect(privateMessageSafetyPolicyFromSetting({ firstContactsPerDay: 1 })).toMatchObject({
      newPersonIntervalMs: extra.newPersonIntervalMs, newPersonBurst: extra.newPersonBurst, groupMessageIntervalMs: extra.groupMessageIntervalMs });
    // 12-08: above the account's traffic limit (20 unless raised) a value is clamped, not refused; see trafficLimits.test.ts.
    expect(privateMessageSafetyPolicyFromSetting({ privateBurst: 500 }).privateBurst).toBe(20);
    expect(() => privateMessageSafetyPolicyFromSetting({ privateSpacingMs: 0 })).toThrow();
  });
});

describe('PrivateMessageSafety', () => {
  function safety(options: { known?: string[]; store?: MemoryPrivateMessageSafetyStore | { update: () => Promise<never>; close: () => Promise<void> } } = {}) {
    let now = T0;
    const sleeps: number[] = [];
    const guard = new PrivateMessageSafety({
      accountId: 'account-1',
      store: (options.store ?? new MemoryPrivateMessageSafetyStore()) as MemoryPrivateMessageSafetyStore,
      policy: () => policy,
      isKnownContact: async (chatId) => (options.known ?? []).includes(chatId),
      now: () => now,
      sleep: async (ms) => { sleeps.push(ms); now += ms; },
      random: () => 0
    });
    return { guard, sleeps, advance: (ms: number) => { now += ms; } };
  }

  it('sends a host login code and its explanation back to back under the Standard policy, still counting both', async () => {
    const { guard, sleeps } = safety({ known: ['member@lid'] });
    await expect(guard.admit('member@lid', { tier: 'critical' })).resolves.toBe('contact');
    await expect(guard.admit('member@lid', { tier: 'critical' })).resolves.toBe('contact');
    expect(sleeps).toEqual([]);
    // An ordinary private message right after still waits the account-wide spacing.
    await expect(guard.admit('member@lid')).resolves.toBe('contact');
    expect(sleeps).toEqual([policy.privateSpacingMs]);
  });

  it('keeps the throttle pause for login codes: only the waits are skipped', () => {
    let state = emptyPrivateMessageSafetyState();
    state = { ...state, pauseUntil: T0 + HOUR };
    expect(decidePrivateMessage(state, { chatId: 'stranger@lid', isContact: false, now: T0, jitterMs: 0, policy, tier: 'critical' }).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + HOUR, reason: 'throttle-pause', audience: 'first-contact' });
    const sent = decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: 'a@lid', isContact: true, now: T0, jitterMs: 0, policy, tier: 'critical' });
    expect(sent.state.lastSendAt).toBe(T0);
  });

  it('exempts only the host marker: a plugin-set authentication-code label still waits for spacing', async () => {
    const adapter = new MockTransportAdapter();
    vi.spyOn(adapter, 'sendText').mockResolvedValue({ messageId: 'm1' } as never);
    let now = T0;
    const sleeps: number[] = [];
    const guard = new PrivateMessageSafety({
      accountId: 'account-1', store: new MemoryPrivateMessageSafetyStore(), policy: () => policy,
      isKnownContact: async () => true, now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; }, random: () => 0
    });
    const transport = createTestPacedTransport({ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['sendText']) }, {
      privateMessageSafety: guard
    });
    // Plugin path: options cross a JSON bridge, so only the label can arrive.
    const pluginOptions = JSON.parse(JSON.stringify({ sensitiveContent: 'authentication-code', ...hostAuthenticationCodeSend() }));
    await transport.sendText('member@lid', 'first', pluginOptions);
    await transport.sendText('member@lid', 'second', pluginOptions);
    expect(sleeps).toEqual([policy.privateSpacingMs]);
    // MFA path: code and explanation back to back, no wait.
    now += HOUR;
    sleeps.length = 0;
    await transport.sendText('member@lid', 'code', { sensitiveContent: 'authentication-code', ...hostAuthenticationCodeSend() });
    await transport.sendText('member@lid', 'explanation', { sensitiveContent: 'authentication-code', ...hostAuthenticationCodeSend() });
    expect(sleeps).toEqual([]);
  });

  it('passes only the host marker from the pace gate to the safety check, as critical', async () => {
    const admit = vi.fn(async () => 'contact' as const);
    const adapter = new MockTransportAdapter();
    vi.spyOn(adapter, 'sendText').mockResolvedValue({ messageId: 'm1' } as never);
    const transport = createTestPacedTransport({ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['sendText']) }, {
      privateMessageSafety: { admit, noteSendFailure: vi.fn(), markRequester: vi.fn(), close: vi.fn() } as never
    });
    await transport.sendText('member@lid', 'code', { sensitiveContent: 'authentication-code', ...hostAuthenticationCodeSend() });
    await transport.sendText('member@lid', 'label only', { sensitiveContent: 'authentication-code' });
    expect(admit.mock.calls).toEqual([['member@lid', { tier: 'critical' }], ['member@lid', { tier: 'background' }]]);
  });

  it('skips admission only for an in-process crew-reserved send', async () => {
    const admit = vi.fn(async (_chatId: string, _options?: unknown) => 'first-contact' as const);
    const adapter = new MockTransportAdapter();
    vi.spyOn(adapter, 'sendText').mockResolvedValue({ messageId: 'm1' } as never);
    const transport = createTestPacedTransport({ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['sendText']) }, {
      privateMessageSafety: { admit, noteSendFailure: vi.fn(), markRequester: vi.fn(), close: vi.fn() } as never
    });
    await transport.sendText('member@lid', 'reserved', { ...crewReservedPrivateSend() } as never);
    // Across a JSON bridge (plugins) the marker cannot arrive, so nobody outside the host can skip admission.
    await transport.sendText('member@lid', 'forged', JSON.parse(JSON.stringify({ ...crewReservedPrivateSend() })));
    expect(admit.mock.calls.map(([chatId]) => chatId)).toEqual(['member@lid']);
    expect(adapter.sendText).toHaveBeenCalledTimes(2);
  });

  it('waits out the short spacing inline and holds a second first contact', async () => {
    const { guard, sleeps } = safety({ known: ['friend@lid'] });
    await expect(guard.admit('a@lid')).resolves.toBe('first-contact');
    await expect(guard.admit('friend@lid')).resolves.toBe('contact');
    expect(sleeps).toEqual([policy.privateSpacingMs]);
    const held = await guard.admit('b@lid').catch((error: unknown) => error);
    expect(held).toBeInstanceOf(PrivateMessageHeldError);
    expect(held).toMatchObject({ reason: 'new-person-pace', audience: 'first-contact', code: 'private_message_held' });
  });

  it('sends to a phone number when the person replied from their @lid (12-09 fix)', async () => {
    const messages = [{ chatId: 'p@lid', fromMe: false }];
    const findFirst = vi.fn(async (args: { where: { chatId: string | { in: string[] }; fromMe: boolean } }) => {
      const ids = typeof args.where.chatId === 'string' ? [args.where.chatId] : args.where.chatId.in;
      return messages.some((m) => ids.includes(m.chatId) && m.fromMe === args.where.fromMe) ? { id: 'm' } : null;
    });
    const aliasesOf = async (chatId: string) => (chatId === 'p@s.whatsapp.net' || chatId === 'p@lid' ? ['p@s.whatsapp.net', 'p@lid'] : [chatId]);
    const known = archivedPrivateContactLookup({ waMessage: { findFirst } }, 'binding-1', aliasesOf);
    await expect(known('p@s.whatsapp.net')).resolves.toBe(true);
    await expect(archivedPrivateContactLookup({ waMessage: { findFirst } }, 'binding-1')('p@s.whatsapp.net')).resolves.toBe(false);
    const store = new MemoryPrivateMessageSafetyStore();
    let now = T0;
    const guard = new PrivateMessageSafety({ accountId: 'account-1', store, policy: () => policy, isKnownContact: known, chatAliases: aliasesOf,
      now: () => now, sleep: async (ms) => { now += ms; }, random: () => 0 });
    await expect(guard.admit('p@s.whatsapp.net')).resolves.toBe('contact');
    // A contact only waits out the spacing (the clock moves with the wait).
    await expect(guard.admit('p@s.whatsapp.net')).resolves.toBe('contact');
    expect(now).toBe(T0 + policy.privateSpacingMs);
  });

  it('keeps one count for a new person across their addresses, and the crew reads it the same way', async () => {
    const store = new MemoryPrivateMessageSafetyStore();
    const aliasesOf = async () => ['n@s.whatsapp.net', 'n@lid'];
    let now = T0;
    const guard = new PrivateMessageSafety({ accountId: 'account-1', store, policy: () => policy, isKnownContact: async () => false, chatAliases: aliasesOf,
      now: () => now, sleep: async (ms) => { now += ms; }, random: () => 0 });
    await expect(guard.admit('n@s.whatsapp.net')).resolves.toBe('first-contact');
    await expect(guard.admit('n@lid')).rejects.toMatchObject({ reason: 'awaiting-reply' });
    await expect(peekUnanswered({ store, accountId: 'account-1', chatId: 'n@lid', now: T0, aliases: ['n@s.whatsapp.net', 'n@lid'] })).resolves.toBe(1);
    await expect(peekUnanswered({ store, accountId: 'account-1', chatId: 'n@lid', now: T0 })).resolves.toBe(0);
    await guard.markRequester('n@lid');
    await expect(peekPrivateAudience({ store, accountId: 'account-1', chatId: 'n@s.whatsapp.net', isContact: false, now: T0, aliases: ['n@s.whatsapp.net', 'n@lid'] }))
      .resolves.toBe('requester');
  });

  it('reads a person\'s saved addresses once, without asking WhatsApp, and only when one identity matches', async () => {
    let now = T0;
    const findMany = vi.fn(async (args: { where: { OR: Array<{ wid?: { in: string[] } }> } }) => {
      const wid = args.where.OR[0]?.wid?.in[0];
      if (wid === 'p@s.whatsapp.net') return [{ wid: 'p@lid', aliases: [{ wid: 'p@s.whatsapp.net' }, { wid: 'p@c.us' }, { wid: 'g@g.us' }] }];
      if (wid === 'x@lid') return [{ wid: 'x@lid', aliases: [] }, { wid: 'y@lid', aliases: [{ wid: 'x@lid' }] }];
      if (wid === 'broken@lid') throw new Error('database down');
      return [];
    });
    // Through the identity service, as the runtime does (identityArchitecture: alias lookups stay in it).
    const aliasesOf = persistedPrivateChatAliases(new IdentityAddressService({ waIdentity: { findMany } } as never), () => now);
    await expect(aliasesOf('p@s.whatsapp.net')).resolves.toEqual(['p@s.whatsapp.net', 'p@lid', 'p@c.us']);
    await expect(aliasesOf('p@s.whatsapp.net')).resolves.toEqual(['p@s.whatsapp.net', 'p@lid', 'p@c.us']);
    expect(findMany).toHaveBeenCalledTimes(1);
    now += 11 * MINUTE;
    await aliasesOf('p@s.whatsapp.net');
    expect(findMany).toHaveBeenCalledTimes(2);
    await expect(aliasesOf('x@lid')).resolves.toEqual(['x@lid']);
    await expect(aliasesOf('unknown@lid')).resolves.toEqual(['unknown@lid']);
    await expect(aliasesOf('broken@lid')).resolves.toEqual(['broken@lid']);
    await expect(aliasesOf('group@g.us')).resolves.toEqual(['group@g.us']);
  });

  it('holds people who never wrote until WhatsApp\'s time-lock ends, and keeps people who wrote going', async () => {
    const { guard, advance } = safety({ known: ['friend@lid'] });
    await guard.noteReachoutTimelock({ active: true, endsAt: T0 + 2 * 60 * MINUTE });
    await expect(guard.admit('stranger@lid')).rejects.toMatchObject({ reason: 'throttle-pause', retryAt: new Date(T0 + 2 * 60 * MINUTE) });
    await expect(guard.admit('friend@lid')).resolves.toBe('contact');
    // "Released" changes nothing; the pause runs out at the end WhatsApp gave.
    await guard.noteReachoutTimelock({ active: false });
    await expect(guard.admit('stranger@lid')).rejects.toMatchObject({ reason: 'throttle-pause' });
    advance(2 * 60 * MINUTE);
    await expect(guard.admit('stranger@lid')).resolves.toBe('first-contact');
  });

  it('knows a recent command requester, who still counts as a new person', async () => {
    const { guard } = safety();
    await guard.markRequester('r@lid');
    await expect(guard.admit('r@lid')).resolves.toBe('requester');
    await expect(guard.admit('a@lid')).rejects.toMatchObject({ reason: 'new-person-pace' });
  });

  it('holds everyone but known contacts when its shared state is unavailable', async () => {
    const broken = { update: async () => { throw new Error('redis down'); }, close: async () => {} };
    const { guard } = safety({ known: ['friend@lid'], store: broken });
    await expect(guard.admit('friend@lid')).resolves.toBe('contact');
    await expect(guard.admit('a@lid')).rejects.toMatchObject({ reason: 'safety-unavailable' });
  });
});

describe('transport router private message safety', () => {
  it('holds a private send before any provider is called, never holds groups, and pauses after a throttle', async () => {
    const adapter = new MockTransportAdapter();
    const sendText = vi.spyOn(adapter, 'sendText');
    let now = T0;
    const store = new MemoryPrivateMessageSafetyStore();
    const guard = new PrivateMessageSafety({
      accountId: 'account-1', store, policy: () => policy, isKnownContact: async () => false,
      now: () => now, sleep: async (ms) => { now += ms; }, random: () => 0
    });
    const transport = createTestPacedTransport({ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['sendText']) }, {
      privateMessageSafety: guard
    });

    await transport.sendText('a@lid', 'Welcome');
    await expect(transport.sendText('b@lid', 'Welcome')).rejects.toBeInstanceOf(PrivateMessageHeldError);
    await transport.sendText('group@g.us', 'Hello everyone');
    expect(sendText.mock.calls.map(([chatId]) => chatId)).toEqual(['a@lid', 'group@g.us']);

    sendText.mockRejectedValueOnce(new TransportRateLimitError({ providerId: 'whatsmeow', method: 'sendText', source: 'provider', outcome: 'unknown' }));
    now += 30 * MINUTE;
    await expect(transport.sendText('b@lid', 'Welcome')).rejects.toBeInstanceOf(TransportRateLimitError);
    expect(store.snapshot('account-1')?.pauseUntil).toBe(now + policy.throttlePauseMs);
    // Pace gate: WhatsApp's rate limit also pauses all of the account's traffic (at least 5 minutes).
    await expect(transport.sendText('c@lid', 'Welcome')).rejects.toMatchObject({ reason: 'whatsapp-stop' });
  });
});

describe('RedisPrivateMessageSafetyStore', () => {
  it('changes one account state under a lock and releases it', async () => {
    const values = new Map<string, string>();
    const redis = {
      get: vi.fn(async (key: string) => values.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && values.has(key)) return null;
        values.set(key, value);
        return 'OK';
      }),
      eval: vi.fn(async (_script: string, _keys: number, key: string, token: string) => {
        if (values.get(key) === token) { values.delete(key); return 1; }
        return 0;
      })
    };
    const store = new RedisPrivateMessageSafetyStore(redis as never, async () => undefined);
    const result = await store.update('account-1', (state) => ({ state: step(state, 'a@lid', T0).state, result: 'done' }));
    expect(result).toBe('done');
    expect(JSON.parse(values.get('wabp:private-message-safety:v1:account-1')!).unanswered).toEqual({ 'a@lid': { n: 1, at: T0 } });
    expect(values.has('wabp:private-message-safety:v1:account-1:lock')).toBe(false);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { transportCapabilitySet } from '../src/platform/transport/capabilities';
import { createTransportRouter } from '../src/platform/transport/router';
import { TransportRateLimitError } from '../src/platform/transport/transportErrors';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  MemoryPrivateMessageSafetyStore,
  PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES,
  PrivateMessageHeldError,
  PrivateMessageSafety,
  RedisPrivateMessageSafetyStore,
  decidePrivateMessage,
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
import { createTestGroupControlGovernorRuntime } from './support/groupControlGovernor';

const policy = DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-11-30T12:00:00Z');

function step(state: PrivateMessageSafetyState, chatId: string, now: number, isContact = false) {
  return decidePrivateMessage(state, { chatId, isContact, now, jitterMs: 0, policy });
}

describe('private message safety decisions', () => {
  it('allows at most three people messaged first per day, at least 20 minutes apart', () => {
    let state = emptyPrivateMessageSafetyState();
    const first = step(state, 'a@lid', T0);
    expect(first.outcome).toEqual({ kind: 'send', audience: 'first-contact' });
    state = first.state;
    expect(step(state, 'b@lid', T0 + 5 * MINUTE).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + 20 * MINUTE, reason: 'first-contact-spacing', audience: 'first-contact' });
    state = step(state, 'b@lid', T0 + 20 * MINUTE).state;
    state = step(state, 'c@lid', T0 + 40 * MINUTE).state;
    expect(state.firstContacts.map(([chatId]) => chatId)).toEqual(['a@lid', 'b@lid', 'c@lid']);
    expect(step(state, 'd@lid', T0 + 2 * HOUR).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + DAY, reason: 'first-contact-daily-limit', audience: 'first-contact' });
    expect(step(state, 'd@lid', T0 + DAY + 1).outcome.kind).toBe('send');
  });

  it('lets a first contact receive a multi-part message, then holds follow-ups for a day', () => {
    let state = emptyPrivateMessageSafetyState();
    for (const offset of [0, 5_000, 10_000]) {
      const decided = step(state, 'a@lid', T0 + offset);
      expect(decided.outcome.kind).toBe('send');
      state = decided.state;
    }
    expect(step(state, 'a@lid', T0 + HOUR).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + DAY, reason: 'per-contact-daily-limit', audience: 'first-contact' });
  });

  it('holds people who wrote privately only to spacing and the human-pace budgets, and waits out the spacing inline', () => {
    let state = emptyPrivateMessageSafetyState();
    const last = policy.peopleMessagedPerHour - 1;
    for (let index = 0; index <= last; index += 1) {
      const decided = step(state, `contact-${index}@lid`, T0 + index * 5_000, true);
      expect(decided.outcome).toEqual({ kind: 'send', audience: 'contact' });
      state = decided.state;
    }
    expect(step(state, 'contact-0@lid', T0 + last * 5_000 + 500, true).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + last * 5_000 + policy.privateSpacingMs, audience: 'contact' });
    // Human pace (user 12-03): a contact is no reason for superhuman speed.
    expect(step(state, 'contact-new@lid', T0 + (last + 1) * 5_000, true).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + HOUR, reason: 'people-hourly-limit', audience: 'contact' });
  });

  it('answers a recent requester privately, within the hourly limit for people who never wrote', () => {
    let state = markPrivateRequester(emptyPrivateMessageSafetyState(), 'r@lid', T0, policy);
    for (let index = 0; index < policy.newChatMessagesPerHour; index += 1) {
      const decided = step(state, 'r@lid', T0 + index * 5_000);
      expect(decided.outcome).toEqual({ kind: 'send', audience: 'requester' });
      state = decided.state;
    }
    expect(state.firstContacts).toEqual([]);
    expect(step(state, 'r@lid', T0 + 30 * MINUTE).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + HOUR, reason: 'hourly-limit', audience: 'requester' });
    expect(step(state, 'r@lid', T0 + 7 * HOUR).outcome.audience).toBe('first-contact');
  });

  it('welcomes newcomers from their own daily budget instead of the first-contact cap, counting people not messages', () => {
    let state = emptyPrivateMessageSafetyState();
    for (let index = 0; index < 20; index += 1) state = markPrivateNewcomer(state, `new-${index}@lid`, T0, policy);
    let sent = 0;
    for (let index = 0; index < 20; index += 1) {
      for (let part = 0; part < 2; part += 1) {
        const decided = step(state, `new-${index}@lid`, T0 + (index * 2 + part) * 3 * MINUTE);
        if (decided.outcome.kind === 'send') { sent += 1; state = decided.state; expect(decided.outcome.audience).toBe('newcomer'); }
        else expect(decided.outcome).toMatchObject({ kind: 'hold', reason: 'newcomer-daily-limit', audience: 'newcomer' });
      }
    }
    // 15 newcomers (two parts each), far beyond the 3 first contacts a day.
    expect(sent).toBe(policy.newcomersPerDay * 2);
    expect(state.firstContacts).toEqual([]);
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

  it('pauses first contacts after WhatsApp throttles, doubling on a streak, and leaves contacts alone', () => {
    let state = notePrivateThrottle(emptyPrivateMessageSafetyState(), T0, policy);
    expect(step(state, 'a@lid', T0 + HOUR).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + 6 * HOUR, reason: 'throttle-pause', audience: 'first-contact' });
    expect(step(state, 'friend@lid', T0 + HOUR, true).outcome.kind).toBe('send');
    state = notePrivateThrottle(state, T0 + 2 * HOUR, policy);
    expect(state.pauseUntil).toBe(T0 + 14 * HOUR);
  });

  it('stops first contacts entirely when the daily budget is zero', () => {
    const none = { ...policy, firstContactsPerDay: 0 };
    expect(decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: 'a@lid', isContact: false, now: T0, jitterMs: 0, policy: none }).outcome)
      .toMatchObject({ kind: 'hold', reason: 'first-contact-daily-limit' });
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
    expect(PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES.cautious.firstContactsPerDay).toBeLessThan(policy.firstContactsPerDay);
    expect(PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES['extra-cautious'].firstContactsPerDay).toBe(1);
    expect(privateMessageSafetyPolicyFromSetting(undefined)).toEqual(policy);
    // A policy without the human-pace budgets (saved before 0.3.61) takes the ones of the preset its first-contact limit matches.
    const extra = PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES['extra-cautious'];
    expect(privateMessageSafetyPolicyFromSetting({ firstContactsPerDay: 1 })).toEqual({ ...policy, firstContactsPerDay: 1,
      privateMessagesPerHour: extra.privateMessagesPerHour, peopleMessagedPerHour: extra.peopleMessagedPerHour, peopleMessagedPerDay: extra.peopleMessagedPerDay,
      groupMessageSpacingMs: extra.groupMessageSpacingMs, groupMessagesPerHour: extra.groupMessagesPerHour, groupMessagesPerDay: extra.groupMessagesPerDay });
    // 12-08: above the account's traffic limit (20 unless raised) a value is clamped, not refused; see trafficLimits.test.ts.
    expect(privateMessageSafetyPolicyFromSetting({ firstContactsPerDay: 500 }).firstContactsPerDay).toBe(20);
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
    await expect(guard.admit('member@lid', { hostAuthenticationCode: true })).resolves.toBe('contact');
    await expect(guard.admit('member@lid', { hostAuthenticationCode: true })).resolves.toBe('contact');
    expect(sleeps).toEqual([]);
    // An ordinary private message right after still waits the account-wide spacing.
    await expect(guard.admit('member@lid')).resolves.toBe('contact');
    expect(sleeps).toEqual([policy.privateSpacingMs]);
  });

  it('keeps the holds for login codes: only the spacing wait is skipped', () => {
    let state = emptyPrivateMessageSafetyState();
    state = { ...state, pauseUntil: T0 + HOUR };
    expect(decidePrivateMessage(state, { chatId: 'stranger@lid', isContact: false, now: T0, jitterMs: 0, policy, skipSpacing: true }).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + HOUR, reason: 'throttle-pause', audience: 'first-contact' });
    const sent = decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: 'a@lid', isContact: true, now: T0, jitterMs: 0, policy, skipSpacing: true });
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
    const transport = createTransportRouter([{ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['sendText']) }], {
      identityAddresses: { resolveDeliveryAddress: async (wid: string) => wid, resolveGroupParticipantAddress: async (wid: string) => wid, resolveMentionAddress: async (wid: string) => wid },
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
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

  it('passes only the host marker from the router to the safety check', async () => {
    const admit = vi.fn(async () => 'contact' as const);
    const adapter = new MockTransportAdapter();
    vi.spyOn(adapter, 'sendText').mockResolvedValue({ messageId: 'm1' } as never);
    const transport = createTransportRouter([{ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['sendText']) }], {
      identityAddresses: { resolveDeliveryAddress: async (wid: string) => wid, resolveGroupParticipantAddress: async (wid: string) => wid, resolveMentionAddress: async (wid: string) => wid },
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      privateMessageSafety: { admit, noteSendFailure: vi.fn(), markRequester: vi.fn(), close: vi.fn() } as never
    });
    await transport.sendText('member@lid', 'code', { sensitiveContent: 'authentication-code', ...hostAuthenticationCodeSend() });
    await transport.sendText('member@lid', 'label only', { sensitiveContent: 'authentication-code' });
    expect(admit.mock.calls).toEqual([['member@lid', { hostAuthenticationCode: true }], ['member@lid', { hostAuthenticationCode: false }]]);
  });

  it('skips admission only for an in-process crew-reserved send', async () => {
    const admit = vi.fn(async () => 'first-contact' as const);
    const adapter = new MockTransportAdapter();
    vi.spyOn(adapter, 'sendText').mockResolvedValue({ messageId: 'm1' } as never);
    const transport = createTransportRouter([{ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['sendText']) }], {
      identityAddresses: { resolveDeliveryAddress: async (wid: string) => wid, resolveGroupParticipantAddress: async (wid: string) => wid, resolveMentionAddress: async (wid: string) => wid },
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      privateMessageSafety: { admit, noteSendFailure: vi.fn(), markRequester: vi.fn(), close: vi.fn() } as never
    });
    await transport.sendText('member@lid', 'reserved', { ...crewReservedPrivateSend() });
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
    expect(held).toMatchObject({ reason: 'first-contact-spacing', audience: 'first-contact', code: 'private_message_held' });
  });

  it('treats a recent command requester as asked for', async () => {
    const { guard } = safety();
    await guard.admit('a@lid');
    await guard.markRequester('r@lid');
    await expect(guard.admit('r@lid')).resolves.toBe('requester');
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
    const transport = createTransportRouter([{ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['sendText']) }], {
      identityAddresses: { resolveDeliveryAddress: async (wid: string) => wid, resolveGroupParticipantAddress: async (wid: string) => wid, resolveMentionAddress: async (wid: string) => wid },
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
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
    await expect(transport.sendText('c@lid', 'Welcome')).rejects.toMatchObject({ reason: 'throttle-pause' });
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
    expect(JSON.parse(values.get('wabp:private-message-safety:v1:account-1')!).firstContacts).toEqual([['a@lid', T0]]);
    expect(values.has('wabp:private-message-safety:v1:account-1:lock')).toBe(false);
  });
});

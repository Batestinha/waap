import { describe, expect, it } from 'vitest';
import { groupControlGovernorPolicyFromSetting, privateMessageSafetyPolicyFromSetting } from '../src/platform/config/configModel';
import { trafficPresetPolicy, trafficPresetPrivatePolicy } from '../src/platform/operatorConsole/trafficPolicy';
import { budgetRetryAt, MemoryGroupControlBudgetStore } from '../src/platform/transport/groupControlBudgetStore';
import { MemoryGroupControlCooldownStore } from '../src/platform/transport/groupControlCooldownStore';
import {
  DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
  GroupControlGovernor,
  TRANSPORT_GROUP_CONTROL_POLICIES,
  type GroupControlGovernorClock
} from '../src/platform/transport/groupControlGovernor';
import {
  decideGroupMessage,
  decidePrivateMessage,
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  emptyPrivateMessageSafetyState,
  isGroupMessageOperation,
  PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES,
  type PrivateMessageSafetyState
} from '../src/platform/transport/privateMessageSafety';
import { isDefinitelyNotAttemptedTransportRateLimitError, TransportRateLimitError } from '../src/platform/transport/transportErrors';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-03T22:00:00.000Z');
const policy = DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY;
const person = (n: number) => `3519300${String(n).padStart(5, '0')}@s.whatsapp.net`;

/** Sends to contacts one after another, 10 s apart, until one is held; returns the sent count and the hold. */
function sendToContacts(chats: string[], start = T0) {
  let state: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
  let now = start;
  for (let index = 0; index < chats.length; index += 1) {
    const decided = decidePrivateMessage(state, { chatId: chats[index]!, isContact: true, now, jitterMs: 0, policy });
    if (decided.outcome.kind !== 'send') return { sent: index, outcome: decided.outcome, state, now };
    state = decided.state;
    now += 10_000;
  }
  return { sent: chats.length, outcome: undefined, state, now };
}

describe('human pace: private messages, for everyone', () => {
  it('holds a contact past the different-people budget of the hour', () => {
    const result = sendToContacts(Array.from({ length: 25 }, (_, index) => person(index)));
    expect(result.sent).toBe(policy.peopleMessagedPerHour);
    expect(result.outcome).toMatchObject({ kind: 'hold', reason: 'people-hourly-limit', audience: 'contact', untilMs: T0 + HOUR });
  });

  it('lets a conversation go on with someone already messaged this hour, up to the messages budget', () => {
    const many = sendToContacts([...Array.from({ length: policy.peopleMessagedPerHour }, (_, index) => person(index)),
      ...Array.from({ length: 100 }, () => person(0))]);
    expect(many.sent).toBe(policy.privateMessagesPerHour);
    expect(many.outcome).toMatchObject({ kind: 'hold', reason: 'private-hourly-limit' });
  });

  it('counts different people over the day', () => {
    let state: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
    let sent = 0;
    for (let index = 0; index < 150; index += 1) {
      // Spread over the day so the hourly budgets never bind: 5 people an hour.
      const now = T0 + index * 12 * MINUTE;
      const decided = decidePrivateMessage(state, { chatId: person(index), isContact: true, now, jitterMs: 0, policy });
      if (decided.outcome.kind !== 'send') {
        expect(decided.outcome).toMatchObject({ kind: 'hold', reason: 'people-daily-limit' });
        break;
      }
      state = decided.state;
      sent += 1;
    }
    expect(sent).toBe(policy.peopleMessagedPerDay);
  });

  it('keeps the stricter limits for people who never wrote to the bot', () => {
    let state: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
    const first = decidePrivateMessage(state, { chatId: person(1), isContact: false, now: T0, jitterMs: 0, policy });
    state = first.state;
    const second = decidePrivateMessage(state, { chatId: person(2), isContact: false, now: T0 + MINUTE, jitterMs: 0, policy });
    expect(first.outcome.kind).toBe('send');
    expect(second.outcome).toMatchObject({ kind: 'hold', reason: 'first-contact-spacing' });
  });
});

describe('human pace: group messages and message operations', () => {
  it('spaces them, then holds past the hourly and daily budgets', () => {
    let state: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
    const first = decideGroupMessage(state, { now: T0, jitterMs: 0, policy });
    state = first.state;
    expect(first.outcome).toEqual({ kind: 'send' });
    expect(decideGroupMessage(state, { now: T0 + 500, jitterMs: 0, policy }).outcome).toEqual({ kind: 'wait', untilMs: T0 + policy.groupMessageSpacingMs });

    let now = T0;
    for (let sent = 1; sent < policy.groupMessagesPerHour; sent += 1) {
      now += 2_000;
      const decided = decideGroupMessage(state, { now, jitterMs: 0, policy });
      expect(decided.outcome.kind).toBe('send');
      state = decided.state;
    }
    expect(decideGroupMessage(state, { now: now + 2_000, jitterMs: 0, policy }).outcome)
      .toEqual({ kind: 'hold', untilMs: T0 + HOUR, reason: 'group-hourly-limit' });

    const full = { ...emptyPrivateMessageSafetyState(), groupSends: Array.from({ length: policy.groupMessagesPerDay }, (_, index) => T0 - DAY + HOUR + index) };
    expect(decideGroupMessage(full, { now: T0, jitterMs: 0, policy }).outcome).toEqual({ kind: 'hold', untilMs: T0 + HOUR, reason: 'group-daily-limit' });
  });

  it('knows which calls are group messages or message operations', () => {
    expect(isGroupMessageOperation('sendText', ['120363000000000000@g.us', 'hi'])).toBe(true);
    expect(isGroupMessageOperation('sendText', [person(1), 'hi'])).toBe(false);
    expect(isGroupMessageOperation('deleteMessage', [person(1), 'id'])).toBe(true);
    expect(isGroupMessageOperation('voteInPoll', ['120363000000000000@g.us'])).toBe(true);
    expect(isGroupMessageOperation('markMessageRead', ['120363000000000000@g.us'])).toBe(false);
    expect(isGroupMessageOperation('getGroupParticipants', ['120363000000000000@g.us'])).toBe(false);
  });
});

class Clock implements GroupControlGovernorClock {
  constructor(public current: number) {}
  now(): number { return this.current; }
  async sleep(milliseconds: number): Promise<void> { this.current += milliseconds; }
}

describe('human pace: group changes and lookups', () => {
  it('the budget decision names when the oldest counted operation leaves the window', () => {
    const times = [T0, T0 + 1_000, T0 + 2_000];
    expect(budgetRetryAt(times, T0 + 3_000, { perHour: 3 })).toBe(T0 + HOUR);
    expect(budgetRetryAt(times, T0 + 3_000, { perHour: 4 })).toBeUndefined();
    expect(budgetRetryAt(times, T0 + 3_000, { perHour: 10, perDay: 2 })).toBe(T0 + 1_000 + DAY);
  });

  it('does not attempt a change past the hourly budget, and says when it may', async () => {
    const clock = new Clock(T0);
    const governor = new GroupControlGovernor({
      accountId: 'account-1',
      cooldownStore: new MemoryGroupControlCooldownStore(),
      budgetStore: new MemoryGroupControlBudgetStore(),
      policy: () => ({ ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY, mutationSpacingMs: 0, readSpacingMs: 0, spacingJitterMs: 0, mutationsPerHour: 2 }),
      clock,
      random: () => 0
    });
    let calls = 0;
    let firstAt = 0;
    await governor.run('approveMembershipRequest', async () => { calls += 1; firstAt = clock.now(); });
    await governor.run('approveMembershipRequest', async () => { calls += 1; });
    const refused = await governor.run('approveMembershipRequest', async () => { calls += 1; }).catch((error: unknown) => error);
    expect(calls).toBe(2);
    expect(refused).toBeInstanceOf(TransportRateLimitError);
    expect(isDefinitelyNotAttemptedTransportRateLimitError(refused)).toBe(true);
    // Once the first change of the hour leaves the window.
    expect((refused as TransportRateLimitError).retryAt?.getTime()).toBe(firstAt + HOUR);
    // Lookups have their own budget.
    await governor.run('getGroupParticipants', async () => { calls += 1; });
    expect(calls).toBe(3);
    await governor.close();
  });

  it('sends server lookups and account changes through the paced lanes', () => {
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.getUserProfileNames).toEqual({ lane: 'group_control', priority: 'read' });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.downloadProfilePicture).toEqual({ lane: 'group_control', priority: 'read' });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.saveContactToAddressBook).toEqual({ lane: 'group_control', priority: 'mutation' });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.markMessageRead).toEqual({ lane: 'bypass' });
  });
});

describe('human pace: presets and saved settings', () => {
  it('slower presets shrink the budgets', () => {
    expect(trafficPresetPolicy('standard')).toMatchObject({ mutationsPerHour: 60, mutationsPerDay: 400, readsPerHour: 900 });
    expect(trafficPresetPolicy('cautious')).toMatchObject({ mutationsPerHour: 30, mutationsPerDay: 200, readsPerHour: 450, mutationSpacingMs: 4_000 });
    expect(trafficPresetPolicy('extra-cautious')).toMatchObject({ mutationsPerHour: 15, mutationsPerDay: 100, readsPerHour: 225 });
    expect(trafficPresetPrivatePolicy('cautious')).toMatchObject({ peopleMessagedPerHour: 12, groupMessagesPerHour: 40 });
  });

  it('a policy saved before the budgets keeps its preset’s pace', () => {
    const cautiousPrivate = { ...PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES.cautious } as Record<string, number>;
    for (const key of ['privateMessagesPerHour', 'peopleMessagedPerHour', 'peopleMessagedPerDay', 'groupMessageSpacingMs', 'groupMessagesPerHour', 'groupMessagesPerDay']) delete cautiousPrivate[key];
    expect(privateMessageSafetyPolicyFromSetting(cautiousPrivate)).toEqual(PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES.cautious);
    expect(privateMessageSafetyPolicyFromSetting({})).toEqual(DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY);

    const cautiousGroups = { ...trafficPresetPolicy('cautious') } as Record<string, number>;
    for (const key of ['mutationsPerHour', 'mutationsPerDay', 'readsPerHour']) delete cautiousGroups[key];
    expect(groupControlGovernorPolicyFromSetting(cautiousGroups)).toEqual(trafficPresetPolicy('cautious'));
    expect(groupControlGovernorPolicyFromSetting({ mutationsPerHour: 10 })).toMatchObject({ mutationsPerHour: 10, mutationsPerDay: 400 });
  });
});

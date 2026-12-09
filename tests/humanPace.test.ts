import { describe, expect, it } from 'vitest';
import { groupControlGovernorPolicyFromSetting, privateMessageSafetyPolicyFromSetting } from '../src/platform/config/configModel';
import { trafficPresetPolicy, trafficPresetPrivatePolicy } from '../src/platform/operatorConsole/trafficPolicy';
import { bucketLevel, bucketOutlook, bucketReadyAt, bucketTake } from '../src/platform/transport/pace';
import { bucketDecision, MemoryGroupControlBudgetStore } from '../src/platform/transport/groupControlBudgetStore';
import { MemoryGroupControlCooldownStore } from '../src/platform/transport/groupControlCooldownStore';
import {
  DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
  groupControlPaceClass,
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
  MemoryPrivateMessageSafetyStore,
  PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES,
  type PrivateMessageSafetyState
} from '../src/platform/transport/privateMessageSafety';
import { isDefinitelyNotAttemptedTransportRateLimitError, TransportRateLimitError } from '../src/platform/transport/transportErrors';
import { createPaceOutlook } from '../src/platform/transport/paceOutlook';

// User 12-09: "instead of enforcing hourly or daily limits, it simply prevents quick bursts ... no more quota, just a rate".
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse('2026-12-09T22:00:00.000Z');
const policy = DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY;
/** The bucket rules alone, without the minimum gap between messages. */
const noGap = { ...policy, privateSpacingMs: 0, groupMessageSpacingMs: 0 };
const person = (n: number) => `3519300${String(n).padStart(5, '0')}@s.whatsapp.net`;
const GROUP_A = '120363000000000001@g.us';
const GROUP_B = '120363000000000002@g.us';
const GROUP_C = '120363000000000003@g.us';

describe('pace: token buckets', () => {
  const bucket = { intervalMs: 10_000, burst: 4 };

  it('lets a burst through, then one per interval, and refills while quiet', () => {
    let state = undefined as ReturnType<typeof bucketTake> | undefined;
    for (let index = 0; index < 4; index += 1) {
      expect(bucketReadyAt(state, T0, bucket)).toBe(T0);
      state = bucketTake(state, T0, bucket);
    }
    expect(bucketReadyAt(state, T0, bucket)).toBe(T0 + 10_000);
    expect(bucketLevel(state, T0 + 25_000, bucket)).toBeCloseTo(2.5);
    expect(bucketLevel(state, T0 + HOUR, bucket)).toBe(4);
  });

  it('a burst of 0 never fills', () => {
    expect(bucketReadyAt(undefined, T0, { intervalMs: 10_000, burst: 0 })).toBe(Number.POSITIVE_INFINITY);
  });

  it('foresees when a number of calls would start and finish, gap included', () => {
    expect(bucketOutlook(undefined, T0, bucket, 1)).toEqual({ startAt: T0, doneAt: T0 });
    // Four at once, then one every 10 s: the sixth goes 20 s after the first.
    expect(bucketOutlook(undefined, T0, bucket, 6).doneAt).toBe(T0 + 20_000);
    // A gap of 3 s spaces the burst out.
    expect(bucketOutlook(undefined, T0, bucket, 3, 3_000).doneAt).toBe(T0 + 6_000);
  });

  it('keeps the gap between two calls of a class', () => {
    const spaced = { ...bucket, spacingMs: 60_000 };
    const first = bucketDecision(undefined, T0, spaced);
    if (!first.ok) throw new Error('the first call should go');
    const second = bucketDecision(first.next, T0 + 1_000, spaced);
    expect(second).toMatchObject({ ok: false, retryAtMs: T0 + 60_000 });
  });
});

describe('pace: private messages to people who wrote', () => {
  it('lets five go to one person at once, then one per 6 seconds (background work leaves the fifth)', () => {
    let background: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
    for (let index = 0; index < noGap.personBurst - 1; index += 1) {
      background = decidePrivateMessage(background, { chatId: person(1), isContact: true, now: T0, jitterMs: 0, policy: noGap }).state;
    }
    expect(decidePrivateMessage(background, { chatId: person(1), isContact: true, now: T0, jitterMs: 0, policy: noGap }).outcome)
      .toMatchObject({ kind: 'wait', reason: 'person-pace' });
    expect(decidePrivateMessage(background, { chatId: person(1), isContact: true, now: T0, jitterMs: 0, policy: noGap, tier: 'interactive' }).outcome)
      .toEqual({ kind: 'send', audience: 'contact' });
    let state: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
    for (let index = 0; index < noGap.personBurst; index += 1) {
      const decided = decidePrivateMessage(state, { chatId: person(1), isContact: true, now: T0, jitterMs: 0, policy: noGap, tier: 'interactive' });
      expect(decided.outcome).toEqual({ kind: 'send', audience: 'contact' });
      state = decided.state;
    }
    expect(decidePrivateMessage(state, { chatId: person(1), isContact: true, now: T0, jitterMs: 0, policy: noGap, tier: 'interactive' }).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + noGap.personIntervalMs, reason: 'person-pace', audience: 'contact' });
    // Somebody else is not held by that.
    expect(decidePrivateMessage(state, { chatId: person(2), isContact: true, now: T0, jitterMs: 0, policy: noGap }).outcome.kind).toBe('send');
  });

  it('lets ten go to anyone at once, then one per 3 seconds; never a quota for the hour', () => {
    let state: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
    for (let index = 0; index < noGap.privateBurst; index += 1) {
      state = decidePrivateMessage(state, { chatId: person(index), isContact: true, now: T0, jitterMs: 0, policy: noGap }).state;
    }
    expect(decidePrivateMessage(state, { chatId: person(99), isContact: true, now: T0, jitterMs: 0, policy: noGap }).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + noGap.privateIntervalMs, reason: 'private-pace', audience: 'contact' });
    // At the long-run pace, an hour holds 1200 of them: nothing fills up.
    let now = T0 + 30_000;
    let sent = 0;
    for (let index = 0; index < 1_200; index += 1, now += noGap.privateIntervalMs) {
      const decided = decidePrivateMessage(state, { chatId: person(index % 200), isContact: true, now, jitterMs: 0, policy: noGap });
      if (decided.outcome.kind === 'send') { sent += 1; state = decided.state; }
    }
    expect(sent).toBe(1_200);
  });

  it('keeps two seconds (and the jitter) between any two private messages', () => {
    const first = decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: person(1), isContact: true, now: T0, jitterMs: 0, policy });
    expect(decidePrivateMessage(first.state, { chatId: person(2), isContact: true, now: T0 + 500, jitterMs: 700, policy }).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + policy.privateSpacingMs + 700, reason: 'spacing', audience: 'contact' });
  });
});

describe('pace: people who never wrote', () => {
  it('a new person every 90 minutes, three at once but 10 minutes apart', () => {
    let state: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
    const send = (chatId: string, now: number) => decidePrivateMessage(state, { chatId, isContact: false, now, jitterMs: 0, policy });
    expect(send(person(1), T0).outcome).toEqual({ kind: 'send', audience: 'first-contact' });
    state = send(person(1), T0).state;
    expect(send(person(2), T0 + 5 * MINUTE).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + 10 * MINUTE, reason: 'new-person-pace', audience: 'first-contact' });
    state = send(person(2), T0 + 10 * MINUTE).state;
    state = send(person(3), T0 + 20 * MINUTE).state;
    const fourth = send(person(4), T0 + 30 * MINUTE).outcome;
    expect(fourth).toMatchObject({ kind: 'wait', reason: 'new-person-pace' });
    // Two-thirds of a new person had refilled by then; the rest takes another hour.
    expect((fourth as { untilMs: number }).untilMs).toBeGreaterThanOrEqual(T0 + 90 * MINUTE);
    expect((fourth as { untilMs: number }).untilMs).toBeLessThanOrEqual(T0 + 90 * MINUTE + 1);
  });

  it('one message each until they reply, then they are people who wrote', () => {
    const first = decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: person(1), isContact: false, now: T0, jitterMs: 0, policy });
    expect(first.state.unanswered).toEqual({ [person(1)]: { n: 1, at: T0 } });
    expect(decidePrivateMessage(first.state, { chatId: person(1), isContact: false, now: T0 + HOUR, jitterMs: 0, policy }).outcome)
      .toEqual({ kind: 'hold', untilMs: Number.POSITIVE_INFINITY, reason: 'awaiting-reply', audience: 'first-contact' });
    expect(decidePrivateMessage(first.state, { chatId: person(1), isContact: true, now: T0 + HOUR, jitterMs: 0, policy }).outcome)
      .toEqual({ kind: 'send', audience: 'contact' });
    const twice = { ...policy, messagesUntilReply: 2 };
    expect(decidePrivateMessage(first.state, { chatId: person(1), isContact: false, now: T0 + HOUR, jitterMs: 0, policy: twice }).outcome.kind).toBe('send');
  });

  it('counts messages from other bots of the crew, so a hand-off resets nothing', () => {
    expect(decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: person(1), isContact: false, now: T0, jitterMs: 0, policy, unansweredElsewhere: 1 }).outcome)
      .toMatchObject({ kind: 'hold', reason: 'awaiting-reply' });
  });

  it('stops new people when their burst is 0', () => {
    expect(decidePrivateMessage(emptyPrivateMessageSafetyState(), { chatId: person(1), isContact: false, now: T0, jitterMs: 0, policy: { ...policy, newPersonBurst: 0 } }).outcome)
      .toMatchObject({ kind: 'hold', reason: 'new-people-stopped' });
  });

  it('carries the last day of a state saved before 12-09 into the pace, so an upgrade hands out no fresh burst', () => {
    const old = {
      v: 1, requesters: {}, newChatSends: [T0 - HOUR],
      firstContacts: [[person(1), T0 - HOUR], [person(2), T0 - 30 * MINUTE]],
      recipientSends: { [person(1)]: [T0 - HOUR] }
    } as unknown as PrivateMessageSafetyState;
    expect(decidePrivateMessage(old, { chatId: person(1), isContact: false, now: T0, jitterMs: 0, policy }).outcome)
      .toMatchObject({ kind: 'hold', reason: 'awaiting-reply' });
    const third = decidePrivateMessage(old, { chatId: person(3), isContact: false, now: T0, jitterMs: 0, policy });
    expect(third.outcome.kind).toBe('send');
    expect(third.state).not.toHaveProperty('firstContacts');
    expect(decidePrivateMessage(third.state, { chatId: person(4), isContact: false, now: T0 + 10 * MINUTE, jitterMs: 0, policy }).outcome)
      .toMatchObject({ kind: 'wait', reason: 'new-person-pace' });
  });
});

describe('pace: group messages and message operations', () => {
  it('five at once into one chat, ten at once across chats, then one per 6 seconds (interactive; background leaves a fifth)', () => {
    let state: PrivateMessageSafetyState = emptyPrivateMessageSafetyState();
    for (let index = 0; index < noGap.groupChatBurst; index += 1) {
      const decided = decideGroupMessage(state, { now: T0, jitterMs: 0, policy: noGap, chatId: GROUP_A, tier: 'interactive' });
      expect(decided.outcome).toEqual({ kind: 'send' });
      state = decided.state;
    }
    expect(decideGroupMessage(state, { now: T0, jitterMs: 0, policy: noGap, chatId: GROUP_A, tier: 'interactive' }).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + noGap.groupChatIntervalMs, reason: 'group-chat-pace' });
    for (let index = 0; index < noGap.groupChatBurst; index += 1) {
      state = decideGroupMessage(state, { now: T0, jitterMs: 0, policy: noGap, chatId: GROUP_B, tier: 'interactive' }).state;
    }
    expect(decideGroupMessage(state, { now: T0, jitterMs: 0, policy: noGap, chatId: GROUP_C, tier: 'interactive' }).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + noGap.groupMessageIntervalMs, reason: 'group-pace' });
  });

  it('keeps two seconds between two of them', () => {
    const first = decideGroupMessage(emptyPrivateMessageSafetyState(), { now: T0, jitterMs: 0, policy, chatId: GROUP_A });
    expect(decideGroupMessage(first.state, { now: T0 + 500, jitterMs: 0, policy, chatId: GROUP_B }).outcome)
      .toEqual({ kind: 'wait', untilMs: T0 + policy.groupMessageSpacingMs, reason: 'spacing' });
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

describe('pace: group changes and lookups', () => {
  it('sorts each call into its class', () => {
    expect(groupControlPaceClass('getGroupParticipants')).toBe('lookup');
    expect(groupControlPaceClass('approveMembershipRequest')).toBe('groupChange');
    expect(groupControlPaceClass('createGroup')).toBe('groupCreate');
    expect(groupControlPaceClass('saveContactToAddressBook')).toBe('contactSave');
    expect(groupControlPaceClass('markMessageRead')).toBeUndefined();
  });

  it('does not attempt a change past the burst when the wait is long, says when it may, and foresees it', async () => {
    const clock = new Clock(T0);
    const governor = new GroupControlGovernor({
      accountId: 'account-1',
      cooldownStore: new MemoryGroupControlCooldownStore(),
      budgetStore: new MemoryGroupControlBudgetStore(),
      policy: () => ({ ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY, mutationSpacingMs: 0, readSpacingMs: 0, spacingJitterMs: 0, changeBurst: 2, changeIntervalMs: MINUTE }),
      clock,
      random: () => 0
    });
    let calls = 0;
    // The test clock also moves on the cooldown store's timeout race, so times count from the first call.
    let firstAt = 0;
    await governor.run('approveMembershipRequest', async () => { calls += 1; firstAt = clock.now(); });
    await governor.run('approveMembershipRequest', async () => { calls += 1; });
    const refused = await governor.run('approveMembershipRequest', async () => { calls += 1; }).catch((error: unknown) => error);
    expect(calls).toBe(2);
    expect(refused).toBeInstanceOf(TransportRateLimitError);
    expect(isDefinitelyNotAttemptedTransportRateLimitError(refused)).toBe(true);
    expect((refused as TransportRateLimitError).retryAt?.getTime()).toBe(firstAt + MINUTE);
    await expect(governor.outlook('groupChange')).resolves.toMatchObject({ startAt: firstAt + MINUTE, queued: 0 });
    // Lookups have their own bucket.
    await governor.run('getGroupParticipants', async () => { calls += 1; });
    expect(calls).toBe(3);
    await governor.close();
  });

  it('waits out a short wait instead of refusing', async () => {
    const clock = new Clock(T0);
    const governor = new GroupControlGovernor({
      accountId: 'account-1',
      cooldownStore: new MemoryGroupControlCooldownStore(),
      budgetStore: new MemoryGroupControlBudgetStore(),
      policy: () => ({ ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY, mutationSpacingMs: 0, readSpacingMs: 0, spacingJitterMs: 0 }),
      clock,
      random: () => 0
    });
    const startedAt: number[] = [];
    for (let index = 0; index < DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.changeBurst + 2; index += 1) {
      await governor.run('removeParticipant', async () => { startedAt.push(clock.now()); });
    }
    const interval = DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.changeIntervalMs;
    const firstAt = startedAt[0]!;
    expect(startedAt.slice(-3)).toEqual([firstAt, firstAt + interval, firstAt + 2 * interval]);
    await governor.close();
  });

  it('sends server lookups and account changes through the paced lanes', () => {
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.getUserProfileNames).toEqual({ lane: 'group_control', priority: 'read' });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.downloadProfilePicture).toEqual({ lane: 'group_control', priority: 'read' });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.saveContactToAddressBook).toEqual({ lane: 'group_control', priority: 'mutation' });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.markMessageRead).toEqual({ lane: 'bypass' });
  });
});

describe('pace: presets and saved settings', () => {
  it('slower presets double and quadruple the waits and shrink the bursts', () => {
    expect(trafficPresetPolicy('standard')).toMatchObject({ changeIntervalMs: 10_000, changeBurst: 4, lookupIntervalMs: 5_000, lookupBurst: 10, createIntervalMs: HOUR });
    expect(trafficPresetPolicy('cautious')).toMatchObject({ changeIntervalMs: 20_000, changeBurst: 2, lookupBurst: 5, mutationSpacingMs: 4_000 });
    expect(trafficPresetPolicy('extra-cautious')).toMatchObject({ changeIntervalMs: 40_000, changeBurst: 1, createBurst: 1 });
    expect(trafficPresetPrivatePolicy('cautious')).toMatchObject({ newPersonIntervalMs: 3 * HOUR, newPersonBurst: 2, groupMessageIntervalMs: 12_000 });
    expect(trafficPresetPrivatePolicy('extra-cautious')).toMatchObject({ newPersonIntervalMs: 6 * HOUR, newPersonBurst: 1 });
  });

  it('a policy saved with hourly and daily budgets keeps its preset’s pace and drops the budgets', () => {
    const savedCautiousPrivate = { privateSpacingMs: 4_000, spacingJitterMs: 4_000, throttlePauseMs: 12 * HOUR, firstContactsPerDay: 2,
      firstContactSpacingMs: 40 * MINUTE, newcomersPerDay: 3, peopleMessagedPerHour: 12, groupMessagesPerHour: 40 };
    expect(privateMessageSafetyPolicyFromSetting(savedCautiousPrivate)).toEqual(PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES.cautious);
    expect(privateMessageSafetyPolicyFromSetting({})).toEqual(DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY);
    // Stopped first contacts stay stopped.
    expect(privateMessageSafetyPolicyFromSetting({ firstContactsPerDay: 0 }).newPersonBurst).toBe(0);

    const savedCautiousGroups = { mutationSpacingMs: 4_000, readSpacingMs: 500, mutationsPerHour: 30, mutationsPerDay: 200, readsPerHour: 450 };
    expect(groupControlGovernorPolicyFromSetting(savedCautiousGroups)).toMatchObject({ mutationSpacingMs: 4_000, changeIntervalMs: 20_000, changeBurst: 2 });
    expect(groupControlGovernorPolicyFromSetting(savedCautiousGroups)).not.toHaveProperty('mutationsPerHour');
    expect(groupControlGovernorPolicyFromSetting({ ...trafficPresetPolicy('cautious'), mutationsPerHour: 10 })).toEqual(trafficPresetPolicy('cautious'));
  });
});

describe('pace outlook (crew routing, 12-09)', () => {
  const outlookFor = () => {
    const messagePace = new MemoryPrivateMessageSafetyStore();
    const groupPace = new MemoryGroupControlBudgetStore();
    const read = createPaceOutlook({ groupPace, messagePace, groupPolicy: async () => DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
      messagePolicy: async () => policy, queued: async (_accountId, paceClass) => paceClass === 'groupChange' ? 2 : 0 });
    return { read, messagePace, groupPace };
  };

  it('says when an account could start and finish a number of calls, behind what already waits', async () => {
    const { read, groupPace } = outlookFor();
    // Two group changes already wait. Four go from the burst 2.5 s apart (gap and jitter), and the bucket refills
    // meanwhile: the fifth, our last, goes once a token is back, 10 s after the first.
    const changes = await read('account-1', 'groupChange', 3, T0);
    expect(changes.queued).toBe(2);
    expect(changes.startAt).toBe(T0 + 2 * 2_500);
    expect(changes.doneAt).toBe(T0 + 10_000);
    // A lookup bucket left empty: the next lookup waits for a token, one interval.
    await groupPace.take('account-1', 'lookup', T0, { intervalMs: 5_000, burst: 1, spacingMs: 0 });
    expect((await read('account-1', 'lookup', 1, T0)).startAt).toBe(T0 + 5_000);
  });

  it('reads the message pace without changing it, a throttle pause included', async () => {
    const { read, messagePace } = outlookFor();
    await messagePace.update('account-1', (state) => ({ state: decidePrivateMessage(state, { chatId: person(1), isContact: false, now: T0, jitterMs: 0, policy }).state, result: undefined }));
    const before = messagePace.snapshot('account-1');
    const next = await read('account-1', 'privateNew', 1, T0);
    expect(next.startAt).toBe(T0 + policy.newPersonSpacingMs);
    expect(messagePace.snapshot('account-1')).toEqual(before);
    await messagePace.update('account-1', (state) => ({ state: { ...state, pauseUntil: T0 + 6 * HOUR }, result: undefined }));
    await expect(read('account-1', 'privateNew', 1, T0)).resolves.toMatchObject({ startAt: T0 + 6 * HOUR, pausedUntil: T0 + 6 * HOUR });
    // People who wrote are not paused.
    expect((await read('account-1', 'privateKnown', 1, T0)).startAt).toBe(T0 + policy.privateSpacingMs + policy.spacingJitterMs);
    expect((await read('account-1', 'groupMessage', 11, T0)).doneAt).toBeGreaterThan(T0 + 10 * policy.groupMessageSpacingMs);
  });
});

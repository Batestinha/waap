import { operateOperatorChat } from '../src/platform/operatorConsole/whatsappOperations';
import { withBotSendOrigin } from '../src/platform/delivery/sendOrigin';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TRANSPORT_METHOD_NAMES, transportCapabilitySet, type RoutedTransportMethodName } from '../src/platform/transport/capabilities';
import { MemoryGroupControlBudgetStore } from '../src/platform/transport/groupControlBudgetStore';
import { MemoryGroupControlCooldownStore } from '../src/platform/transport/groupControlCooldownStore';
import {
  DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
  GroupControlGovernor,
  TRANSPORT_GROUP_CONTROL_POLICIES,
  createGroupControlGovernorRuntime,
  type GroupControlGovernorPolicy
} from '../src/platform/transport/groupControlGovernor';
import { paceReserve } from '../src/platform/transport/pace';
import { TRANSPORT_PACE_RULES, currentPaceTier, resolvePaceRule, runWithPaceTier } from '../src/platform/transport/paceGate';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  MemoryPrivateMessageSafetyStore,
  PrivateMessageHeldError,
  PrivateMessageSafety,
  hostAuthenticationCodeSend
} from '../src/platform/transport/privateMessageSafety';
import { TransportDeliveryError, TransportRateLimitError } from '../src/platform/transport/transportErrors';
import { MockTransportAdapter } from './support/transportTypes';
import { createTestPacedTransport } from './support/pacedTransport';
import { testGroupControlPolicy } from './support/groupControlGovernor';

const T0 = Date.UTC(2026, 11, 9, 18, 0, 0);
const MINUTE = 60_000;

/** One clock for the gate, the governor and the message pace. */
function harness(policyOverrides: Partial<GroupControlGovernorPolicy> = {}, options: { messages?: boolean; known?: boolean } = {}) {
  let now = T0;
  const sleeps: number[] = [];
  const clock = {
    now: () => now,
    sleep: async (ms: number) => { sleeps.push(ms); now += ms; },
    /** The governor's sleep: it races store reads against a timeout and aborts the timeout once the read wins. */
    governorSleep: (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
      setImmediate(() => {
        if (signal?.aborted) return;
        sleeps.push(ms);
        now += ms;
        resolve();
      });
    })
  };
  const policy = testGroupControlPolicy({ maxEligibilityWaitMs: 10_000, ...policyOverrides });
  const budgetStore = new MemoryGroupControlBudgetStore();
  const governor = createGroupControlGovernorRuntime(new GroupControlGovernor({
    accountId: 'test-account',
    cooldownStore: new MemoryGroupControlCooldownStore(),
    budgetStore,
    policy: () => policy,
    clock: { now: clock.now, sleep: (ms, signal) => clock.governorSleep(ms, signal) },
    random: () => 0
  }), async () => undefined);
  const privateMessageSafety = options.messages === false ? undefined : new PrivateMessageSafety({
    accountId: 'test-account',
    store: new MemoryPrivateMessageSafetyStore(),
    policy: () => ({ ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY, spacingJitterMs: 0 }),
    isKnownContact: async () => options.known ?? false,
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0
  });
  const adapter = new MockTransportAdapter();
  const extra = adapter as unknown as Record<string, unknown>;
  extra.markMessageRead = vi.fn(async () => undefined);
  extra.operateChat = vi.fn(async () => ({ completed: true }));
  const votes = vi.fn(async (_chatId: string, _id: string, _options: string[], _max: number) => ({ at: now }));
  extra.voteInPoll = async (chatId: string, id: string, selections: string[], max: number) => {
    await votes(chatId, id, selections, max);
    return true;
  };
  extra.subscribeChatPresence = vi.fn(async () => undefined);
  const transport = createTestPacedTransport([{
    id: 'whatsmeow',
    adapter,
    capabilities: transportCapabilitySet(['start', 'stop', 'sendText', 'downloadMedia', 'markMessageRead', 'operateChat',
      'getGroupMetadataSnapshot', 'getKnownChats', 'requestPairingCode', 'subscribeChatPresence', 'voteInPoll'])
  }], { governor, privateMessageSafety, budgetStore, policy, now: clock.now, sleep: clock.sleep });
  return { transport, adapter, votes, sleeps, advance: (ms: number) => { now += ms; }, now: () => now };
}

const rateLimited = (method: string) => new TransportRateLimitError({ providerId: 'whatsmeow', method, source: 'provider', outcome: 'unknown' });

describe('pace gate: every call has a lane', () => {
  it('paces native poll votes and their clears in the message lane', async () => {
    const { transport, votes } = harness({}, { known: true });
    const chatId = '123@g.us';
    const operation = { kind: 'message', action: 'vote', messageId: 'false_123@g.us_POLL' } as const;
    await operateOperatorChat(transport, chatId, { ...operation, options: ['First'] });
    await operateOperatorChat(transport, chatId, { ...operation, options: [] });
    const acceptedAt = await Promise.all(votes.mock.results.map(result => result.value));
    expect(acceptedAt[1]!.at).toBeGreaterThan(acceptedAt[0]!.at);
    expect(votes.mock.calls).toEqual([[chatId, operation.messageId, ['First'], 1], [chatId, operation.messageId, [], 1]]);
    await transport.stop();
  });

  it('covers every routed method, keeps the governor\'s queue and the message pace, and names what each local call reads', () => {
    expect(Object.keys(TRANSPORT_PACE_RULES).sort()).toEqual([...TRANSPORT_METHOD_NAMES].sort());
    for (const method of TRANSPORT_METHOD_NAMES as readonly RoutedTransportMethodName[]) {
      const governed = TRANSPORT_GROUP_CONTROL_POLICIES[method].lane === 'group_control';
      const lane = TRANSPORT_PACE_RULES[method].lane;
      if (governed) expect([method, lane]).toEqual([method,
        ['operateChat', 'operateNativeChatSettings'].includes(method) ? 'by-arguments' : 'governed']);
      else expect([method, lane]).not.toEqual([method, 'governed']);
    }
    const messages = Object.entries(TRANSPORT_PACE_RULES).filter(([, rule]) => rule.lane === 'message').map(([method]) => method).sort();
    expect(messages).toEqual(['deleteMessage', 'editMessage', 'pinMessage', 'sendContacts', 'sendDocument', 'sendGroupHistoryBundle', 'sendMedia',
      'sendNativeAlbumPart', 'sendNativePrompt', 'sendNativeWebMessage', 'sendPoll', 'sendScheduledEvent', 'sendStickerPack', 'sendText',
      'unpinMessage', 'voteInPoll']);
    // A call becomes local only by review: this list changes with the code that answers it.
    const local = Object.entries(TRANSPORT_PACE_RULES).filter(([, rule]) => rule.lane === 'local');
    expect(local.map(([method]) => method).sort()).toEqual(['acknowledgeObjectStateUpdates', 'canSendGroupHistoryBundle', 'claimRequiredGroupCreatorAdd',
      'deleteArchiveShadows', 'getAppStateStatus', 'getArchiveRecoveryMessages', 'getChatHistoryForArchive', 'getChatMessages', 'getContactAliases', 'getCurrentBotWid',
      'getKnownChats', 'getKnownContacts', 'getPendingObjectStateUpdates', 'getPollSendReceipt', 'getPollVotes', 'getPrivateProbeStatuses',
      'isKnownContact', 'pruneArchiveShadows', 'reactivatePollSendHistoryOwner', 'releasePollSendReceipt', 'releasePollSendReceiptsByOwner', 'stop']);
    for (const [, rule] of local) expect((rule as { reads: string }).reads.length).toBeGreaterThan(3);
    expect(TRANSPORT_PACE_RULES.listQuickReplies).toEqual(TRANSPORT_PACE_RULES.listFavoriteStickers);
    expect(TRANSPORT_PACE_RULES.listQuickReplies).toEqual({ lane: 'flow', paceClass: 'lookup' });
  });

  it('decides chat operations by what they do', () => {
    expect(resolvePaceRule('operateChat', ['a@lid', { kind: 'typing' }])).toEqual({ lane: 'flow', paceClass: 'presence' });
    expect(resolvePaceRule('operateChat', ['a@lid', { kind: 'read' }])).toEqual({ lane: 'flow', paceClass: 'receipt' });
    expect(resolvePaceRule('operateChat', ['a@lid', { kind: 'inspect' }])).toEqual({ lane: 'governed', paceClass: 'lookup' });
    expect(resolvePaceRule('operateChat', ['a@lid', { kind: 'archive' }])).toEqual({ lane: 'governed', paceClass: 'contactSave' });
    expect(resolvePaceRule('operateChat', ['a@lid', { kind: 'location', latitude: 1, longitude: 2 }])).toEqual({ lane: 'message' });
    expect(resolvePaceRule('operateChat', ['g@g.us', { kind: 'message', messageId: 'm', action: 'forward', destinationChatId: 'b@lid' }]))
      .toEqual({ lane: 'message', chatId: 'b@lid' });
    expect(resolvePaceRule('operateChat', ['g@g.us', { kind: 'message', messageId: 'm', action: 'react', emoji: 'x' }]))
      .toEqual({ lane: 'message', operation: true });
    expect(resolvePaceRule('operateChat', ['g@g.us', { kind: 'message', messageId: 'm', action: 'star' }]))
      .toEqual({ lane: 'governed', paceClass: 'contactSave' });
  });

  it('builds transports only in the factory, and only the whatsmeow adapter talks to the daemon', () => {
    const root = join(__dirname, '..', 'src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== 'node_modules' && name !== 'client' && name !== 'whatsmeow') walk(path);
          continue;
        }
        if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
        const file = relative(root, path);
        const text = readFileSync(path, 'utf8');
        if (/new (WhatsmeowRpcAdapter|BaileysAdapter)\(|createTransportRouter\(/.test(text)
          && file !== join('platform', 'transport', 'factory.ts') && file !== join('platform', 'transport', 'router.ts')) offenders.push(file);
        if (/\.WA_WHATSMEOW_DAEMON_URL\b/.test(text) && file !== join('platform', 'transport', 'whatsmeowRpcAdapter.ts')) offenders.push(file);
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  it('hides the router\'s internals, so nothing reaches a provider around the gate', () => {
    const { transport } = harness();
    expect((transport as unknown as Record<string, unknown>).invoke).toBeUndefined();
    expect((transport as unknown as Record<string, unknown>).invokeRouted).toBeUndefined();
    expect(typeof transport.getTransportStatus).toBe('function');
  });
});

describe('pace gate: lanes', () => {
  it('paces media downloads by their bucket and refuses past the longest wait', async () => {
    const { transport, adapter, sleeps } = harness({ mediaIntervalMs: 2_000, mediaBurst: 2, maxEligibilityWaitMs: 3_000 });
    const download = vi.spyOn(adapter, 'downloadMedia');
    await transport.downloadMedia('m1');
    await transport.downloadMedia('m2');
    expect(sleeps).toEqual([]);
    await transport.downloadMedia('m3');
    expect(sleeps).toEqual([2_000]);
    const harsh = harness({ mediaIntervalMs: 60_000, mediaBurst: 1, maxEligibilityWaitMs: 3_000 });
    await harsh.transport.downloadMedia('m1');
    await expect(harsh.transport.downloadMedia('m2')).rejects.toMatchObject({ source: 'local_cooldown', outcome: 'not_attempted' });
    expect(download).toHaveBeenCalledTimes(3);
  });

  it('paces read receipts and skips presence immediately when its bucket is full', async () => {
    const { transport, sleeps } = harness({ receiptIntervalMs: 1_000, receiptBurst: 1, presenceIntervalMs: 2_000, presenceBurst: 1 });
    await transport.markMessageRead!('m1', new Date(T0));
    await transport.markMessageRead!('m2', new Date(T0));
    await transport.operateChat!('a@lid', { kind: 'typing' });
    await expect(transport.subscribeChatPresence!('a@lid')).rejects.toMatchObject({ outcome: 'not_attempted' });
    await expect(transport.operateChat!('a@lid', { kind: 'clear-presence' })).rejects.toMatchObject({ outcome: 'not_attempted' });
    await transport.sendText('123@g.us', 'message');
    expect(sleeps).toEqual([1_000]);
  });

  it('refuses messages when the process has no message pace', async () => {
    const { transport, adapter } = harness({}, { messages: false });
    const send = vi.spyOn(adapter, 'sendText');
    await expect(transport.sendText('a@lid', 'hello')).rejects.toBeInstanceOf(PrivateMessageHeldError);
    await expect(transport.operateChat!('g@g.us', { kind: 'location', latitude: 1, longitude: 2 })).rejects.toBeInstanceOf(PrivateMessageHeldError);
    expect(send).not.toHaveBeenCalled();
  });

  it('treats a location or a forward to someone who never wrote as a first contact', async () => {
    const { transport } = harness();
    await transport.operateChat!('a@lid', { kind: 'location', latitude: 1, longitude: 2 });
    // Follow-ups still use the same pace.
    await expect(transport.operateChat!('g@g.us', { kind: 'message', messageId: 'm', action: 'forward', destinationChatId: 'a@lid' }))
      .resolves.toMatchObject({ completed: true });
  });

  it('waits for its own bucket when connecting, however long, and lets local calls through', async () => {
    const { transport, sleeps } = harness();
    for (let index = 0; index < 4; index += 1) await transport.start({});
    expect(sleeps).toEqual([2 * MINUTE]);
    await transport.getKnownChats!();
    expect(sleeps).toEqual([2 * MINUTE]);
  });
});

describe('pace gate: WhatsApp\'s stop', () => {
  it('pauses all of the account\'s traffic after a rate limit on any call, at least 5 minutes, doubling', async () => {
    const { transport, adapter, advance } = harness({ baseCooldownMs: 1_000, maxCooldownMs: 60 * MINUTE, cooldownJitterMs: 0, maxEligibilityWaitMs: 0 },
      { known: true });
    vi.spyOn(adapter, 'downloadMedia').mockRejectedValueOnce(rateLimited('downloadMedia'));
    await expect(transport.downloadMedia('m1')).rejects.toBeInstanceOf(TransportRateLimitError);
    // Saved settings of a second are raised to the 5-minute floor.
    await expect(transport.sendText('a@lid', 'hello')).rejects.toMatchObject({ reason: 'whatsapp-stop' });
    await expect(transport.getGroupMetadataSnapshot('g@g.us')).rejects.toMatchObject({ source: 'local_cooldown' });
    await expect(transport.markMessageRead!('m1', new Date(T0))).rejects.toMatchObject({ source: 'local_cooldown' });
    // Login codes stop too: WhatsApp said stop.
    await expect(transport.sendText('a@lid', 'code', { ...hostAuthenticationCodeSend() } as never)).rejects.toMatchObject({ reason: 'whatsapp-stop' });
    // Connecting is not held (it receives); it keeps its own pace.
    await expect(transport.start({})).resolves.toBeUndefined();
    advance(5 * MINUTE);
    await expect(transport.sendText('a@lid', 'hello')).resolves.toBeDefined();
    // A second rate limit soon after doubles the pause.
    vi.spyOn(adapter, 'sendText').mockRejectedValueOnce(rateLimited('sendText'));
    advance(10_000);
    await expect(transport.sendText('a@lid', 'again')).rejects.toBeInstanceOf(TransportRateLimitError);
    advance(5 * MINUTE + 1);
    await expect(transport.getKnownChats!()).resolves.toBeDefined();
    await expect(transport.markMessageRead!('m2', new Date(T0))).rejects.toMatchObject({ source: 'local_cooldown' });
    advance(5 * MINUTE);
    await expect(transport.markMessageRead!('m2', new Date(T0))).resolves.toBeUndefined();
  });
});

describe('pace gate: priority instead of exceptions', () => {
  it('keeps a fifth of each burst for interactive and critical work', () => {
    expect([1, 3, 4, 5, 10, 20].map((burst) => paceReserve('background', burst))).toEqual([0, 0, 0, 1, 2, 4]);
    expect(paceReserve('interactive', 10)).toBe(0);
    expect(paceReserve('critical', 10)).toBe(0);
  });

  it('lets interactive work use the reserve background work leaves', async () => {
    const { transport } = harness({ lookupIntervalMs: 60_000, lookupBurst: 5, maxEligibilityWaitMs: 0 });
    for (let index = 0; index < 4; index += 1) await transport.getGroupMetadataSnapshot('g@g.us');
    await expect(transport.getGroupMetadataSnapshot('g@g.us')).rejects.toMatchObject({ source: 'local_cooldown' });
    await expect(runWithPaceTier('interactive', () => transport.getGroupMetadataSnapshot('g@g.us'))).resolves.toBeDefined();
    await expect(runWithPaceTier('interactive', () => transport.getGroupMetadataSnapshot('g@g.us'))).rejects.toMatchObject({ source: 'local_cooldown' });
  });

  it('never makes critical work wait for the pace, and makes everything else make up for it', async () => {
    const { transport, sleeps } = harness({ mediaIntervalMs: 10_000, mediaBurst: 1, maxEligibilityWaitMs: 60_000 });
    await transport.downloadMedia('m1');
    await runWithPaceTier('critical', () => transport.downloadMedia('m2'));
    expect(sleeps).toEqual([]);
    // The bucket went below zero: the next background download waits for two tokens' worth.
    await transport.downloadMedia('m3');
    expect(sleeps).toEqual([20_000]);
  });

  it('runs a call at the highest of its context and its own markers', async () => {
    expect(currentPaceTier()).toBeUndefined();
    await runWithPaceTier('interactive', async () => {
      expect(currentPaceTier()).toBe('interactive');
      await runWithPaceTier('background', async () => expect(currentPaceTier()).toBe('background'));
    });
  });
});

describe('pace gate: defaults', () => {
  it('pauses at least 5 minutes after a rate limit, doubling to an hour, and paces the new classes', () => {
    expect(DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY).toMatchObject({
      baseCooldownMs: 5 * MINUTE, maxCooldownMs: 60 * MINUTE, strikeResetAfterMs: 60 * MINUTE,
      mediaIntervalMs: 2_000, mediaBurst: 10, receiptIntervalMs: 2_000, receiptBurst: 20, presenceIntervalMs: 2_000, presenceBurst: 10
    });
  });
});

describe('pace gate: WhatsApp time-locks messages to new people', () => {
  it('pauses people who never wrote after a 463, and keeps sending to people who did', async () => {
    const { transport, adapter, now } = harness({}, { known: false });
    const extra = adapter as unknown as { sendText: (...args: unknown[]) => Promise<unknown> };
    const original = extra.sendText.bind(adapter);
    extra.sendText = async () => {
      throw new TransportDeliveryError('server returned error 463', 'not_sent', 'delivery_rejected', { cause: { code: 'reachout_timelock' } });
    };
    await expect(transport.sendText('first@lid', 'hello')).rejects.toBeInstanceOf(TransportDeliveryError);
    extra.sendText = original;
    // Six hours (no end given): someone new is held well past the inline wait.
    await expect(transport.sendText('second@lid', 'hello')).rejects.toMatchObject({ reason: 'throttle-pause' });
    const held = await transport.sendText('second@lid', 'hello').catch((error: { retryAt?: Date }) => error.retryAt);
    expect((held as Date).getTime() - now()).toBeGreaterThanOrEqual(5 * 60 * MINUTE);
  });
});

describe('pace gate: "typing…" before sends (step 3)', () => {
  function typingAccount(options: { presenceBurst?: number } = {}) {
    let now = T0;
    const sleeps: number[] = [];
    const policy = testGroupControlPolicy({ maxEligibilityWaitMs: 0, presenceBurst: options.presenceBurst ?? 10, presenceIntervalMs: 2_000 });
    const adapter = new MockTransportAdapter();
    const calls: string[] = [];
    const extra = adapter as unknown as Record<string, unknown>;
    extra.operateChat = vi.fn(async (_chatId: string, operation: { kind: string }) => { calls.push(operation.kind); return { completed: true }; });
    const original = adapter.sendText.bind(adapter);
    adapter.sendText = (async (...args: Parameters<typeof adapter.sendText>) => { calls.push('send'); return original(...args); }) as typeof adapter.sendText;
    const transport = createTestPacedTransport([{
      id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['start', 'stop', 'sendText', 'sendMedia', 'operateChat'])
    }], { policy, typing: true, random: () => 0.5, now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; } });
    return { transport, calls, sleeps };
  }

  it('types for about as long as the text takes, between 1 and 4 seconds, then sends', async () => {
    const { transport, calls, sleeps } = typingAccount();
    await transport.sendText('120363000000000001@g.us', 'ok');
    await transport.sendText('120363000000000001@g.us', 'x'.repeat(60));
    await transport.sendText('120363000000000001@g.us', 'x'.repeat(500));
    expect(calls).toEqual(['typing', 'send', 'typing', 'send', 'typing', 'send']);
    expect(sleeps.filter((ms) => ms >= 1_000)).toEqual([1_000, 1_800, 4_000]);
  });

  it('never holds a message back: without typing pace left, it sends without typing', async () => {
    const { transport, calls } = typingAccount({ presenceBurst: 1 });
    await transport.sendText('120363000000000001@g.us', 'one');
    await transport.sendText('120363000000000001@g.us', 'two');
    expect(calls).toEqual(['typing', 'send', 'send']);
  });

  it('does not simulate typing again for a console send', async () => {
    const { transport, calls, sleeps } = typingAccount();
    await withBotSendOrigin({ kind: 'operator' }, () => transport.sendText('123@g.us', 'message'));
    expect(calls).toEqual(['send']);
    expect(sleeps).toEqual([]);
  });

  it('skips typing for critical sends', async () => {
    const { transport, calls } = typingAccount();
    await runWithPaceTier('critical', () => transport.sendText('120363000000000001@g.us', 'code 123456'));
    expect(calls).toEqual(['send']);
  });
});

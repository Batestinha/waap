import { MemoryGroupControlBudgetStore, type GroupControlBudgetStore } from '../../src/platform/transport/groupControlBudgetStore';
import type { GroupControlGovernorPolicy, GroupControlGovernorRuntime } from '../../src/platform/transport/groupControlGovernor';
import type { GroupSnapshotCache } from '../../src/platform/transport/groupSnapshotCache';
import { createPacedTransport, PaceGate } from '../../src/platform/transport/paceGate';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  MemoryPrivateMessageSafetyStore,
  PrivateMessageSafety
} from '../../src/platform/transport/privateMessageSafety';
import { createTransportRouter, type TransportProviderBinding, type TransportRouterOptions } from '../../src/platform/transport/router';
import type { TransportAdapter } from '../../src/platform/transport/transportTypes';
import { createTestGroupControlGovernorRuntime, testGroupControlPolicy } from './groupControlGovernor';

export const passThroughIdentityAddresses = {
  resolveDeliveryAddress: async (wid: string) => wid,
  resolveGroupParticipantAddress: async (wid: string) => wid,
  resolveMentionAddress: async (wid: string) => wid
};

/**
 * A message pace that never holds anything, on a clock of its own (no timers): for tests about routing, not pace. The
 * gate refuses messages without a message pace, as production does.
 */
export function permissiveMessagePace(): PrivateMessageSafety {
  let now = Date.now();
  return new PrivateMessageSafety({
    accountId: 'test-account',
    store: new MemoryPrivateMessageSafetyStore(),
    policy: () => ({
      ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
      privateSpacingMs: 1, spacingJitterMs: 0, privateIntervalMs: 1, privateBurst: 100_000, personIntervalMs: 1, personBurst: 100_000,
      newPersonIntervalMs: 1, newPersonBurst: 100_000, newPersonSpacingMs: 1, messagesUntilReply: 100_000,
      groupMessageSpacingMs: 1, groupMessageIntervalMs: 1, groupMessageBurst: 100_000, groupChatIntervalMs: 1, groupChatBurst: 100_000
    }),
    isKnownContact: async () => true,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0
  });
}

/**
 * A router behind the pace gate, as createRuntimeTransport builds it, with no pace unless the test gives one. Pass
 * `privateMessageSafety: undefined` explicitly for a process without a message pace.
 */
export function createTestPacedTransport(
  /** The one provider (whatsmeow); a one-element list is accepted too. */
  provider: TransportProviderBinding | readonly [TransportProviderBinding],
  options: {
    governor?: GroupControlGovernorRuntime | undefined;
    privateMessageSafety?: PrivateMessageSafety | undefined;
    budgetStore?: GroupControlBudgetStore | undefined;
    policy?: GroupControlGovernorPolicy | undefined;
    routerOptions?: TransportRouterOptions | undefined;
    now?: (() => number) | undefined;
    sleep?: ((ms: number) => Promise<void>) | undefined;
    accountId?: string | undefined;
    snapshots?: GroupSnapshotCache | undefined;
    currentBotWid?: (() => Promise<string | undefined>) | undefined;
    pluginQueuePriority?: ((pluginId: string) => boolean | Promise<boolean>) | undefined;
    typing?: boolean | undefined;
    random?: (() => number) | undefined;
  } = {}
): TransportAdapter {
  const governor = options.governor ?? createTestGroupControlGovernorRuntime();
  const privateMessageSafety = 'privateMessageSafety' in options ? options.privateMessageSafety : permissiveMessagePace();
  const policy = options.policy ?? testGroupControlPolicy();
  const router = createTransportRouter(Array.isArray(provider) ? provider[0] : provider as TransportProviderBinding, { identityAddresses: passThroughIdentityAddresses, ...options.routerOptions });
  const gate = new PaceGate({
    accountId: options.accountId ?? 'test-account',
    governor,
    privateMessageSafety,
    budgetStore: options.budgetStore ?? new MemoryGroupControlBudgetStore(),
    policy: () => policy,
    snapshots: options.snapshots,
    currentBotWid: options.currentBotWid,
    pluginQueuePriority: options.pluginQueuePriority,
    typing: options.typing,
    random: options.random,
    now: options.now,
    sleep: options.sleep
  });
  return createPacedTransport(router, gate, {
    close: async () => {
      await Promise.all([governor.close(), privateMessageSafety?.close()]);
    }
  });
}

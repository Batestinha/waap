import { MemoryGroupControlCooldownStore } from '../../src/platform/transport/groupControlCooldownStore';
import {
  createGroupControlGovernorRuntime,
  DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
  GroupControlGovernor,
  type GroupControlGovernorPolicy,
  type GroupControlGovernorRuntime
} from '../../src/platform/transport/groupControlGovernor';

/** A governor policy with no pace unless a test asks for one: the pace's own tests are in humanPace.test.ts and paceGate.test.ts. */
export function testGroupControlPolicy(overrides: Partial<GroupControlGovernorPolicy> = {}): GroupControlGovernorPolicy {
  return {
    ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
    mutationSpacingMs: 0,
    readSpacingMs: 0,
    spacingJitterMs: 0,
    lookupIntervalMs: 1, lookupBurst: 10_000, changeIntervalMs: 1, changeBurst: 10_000,
    contactSaveIntervalMs: 1, contactSaveBurst: 10_000, createIntervalMs: 1, createBurst: 10_000, createSpacingMs: 0,
    mediaIntervalMs: 1, mediaBurst: 10_000, receiptIntervalMs: 1, receiptBurst: 10_000, presenceIntervalMs: 1, presenceBurst: 10_000,
    ...overrides
  };
}

export function createTestGroupControlGovernorRuntime(
  overrides: Partial<GroupControlGovernorPolicy> = {}
): GroupControlGovernorRuntime {
  const policy = testGroupControlPolicy(overrides);
  const governor = new GroupControlGovernor({
    accountId: 'test-account',
    cooldownStore: new MemoryGroupControlCooldownStore(),
    policy: () => policy,
    random: () => 0
  });
  return createGroupControlGovernorRuntime(governor, async () => undefined);
}

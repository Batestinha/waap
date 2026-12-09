import { MemoryGroupControlCooldownStore } from '../../src/platform/transport/groupControlCooldownStore';
import {
  createGroupControlGovernorRuntime,
  DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
  GroupControlGovernor,
  type GroupControlGovernorPolicy,
  type GroupControlGovernorRuntime
} from '../../src/platform/transport/groupControlGovernor';

export function createTestGroupControlGovernorRuntime(
  overrides: Partial<GroupControlGovernorPolicy> = {}
): GroupControlGovernorRuntime {
  const policy = {
    ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
    mutationSpacingMs: 0,
    readSpacingMs: 0,
    spacingJitterMs: 0,
    // No pace unless a test asks for one: its own tests are in humanPace.test.ts.
    lookupIntervalMs: 1, lookupBurst: 10_000, changeIntervalMs: 1, changeBurst: 10_000,
    contactSaveIntervalMs: 1, contactSaveBurst: 10_000, createIntervalMs: 1, createBurst: 10_000, createSpacingMs: 0,
    ...overrides
  };
  const governor = new GroupControlGovernor({
    accountId: 'test-account',
    cooldownStore: new MemoryGroupControlCooldownStore(),
    policy: () => policy,
    random: () => 0
  });
  return createGroupControlGovernorRuntime(governor, async () => undefined);
}

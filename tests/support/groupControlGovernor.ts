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

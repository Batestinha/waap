// Exercise the successor's actual subgroup registrations in isolation from its other services.
import { communitySubgroupsManifest } from '../../.cache/official-plugin-tests/admin-assistant/src/subgroups/manifest';
import { registerCommunitySubgroupCommands } from '../../.cache/official-plugin-tests/admin-assistant/src/subgroups/commands';
import { registerCommunitySubgroupServices } from '../../.cache/official-plugin-tests/admin-assistant/src/subgroups/service';

export const communitySubgroupsPlugin = {
  manifest: communitySubgroupsManifest,
  registerCommands: registerCommunitySubgroupCommands,
  registerServices: registerCommunitySubgroupServices
};

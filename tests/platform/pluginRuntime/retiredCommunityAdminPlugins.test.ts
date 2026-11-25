import { describe, expect, it } from 'vitest';
import {
  assertCommunityAdminPredecessorNotInstallable,
  isRetiredCommunityAdminPlugin,
  retiredCommunityAdminPluginMessage
} from '../../../src/platform/pluginRuntime/manager/retiredCommunityAdminPlugins';

describe('retired community-admin predecessors', () => {
  it('refuses the three absorbed plugins and leaves community-admin installable', () => {
    for (const pluginId of ['official.moderation', 'official.doas', 'official.community-subgroups']) {
      expect(isRetiredCommunityAdminPlugin(pluginId)).toBe(true);
      expect(() => assertCommunityAdminPredecessorNotInstallable(pluginId)).toThrow(
        retiredCommunityAdminPluginMessage(pluginId)
      );
    }
    expect(isRetiredCommunityAdminPlugin('official.community-admin')).toBe(false);
    expect(() => assertCommunityAdminPredecessorNotInstallable('official.community-admin')).not.toThrow();
  });
});

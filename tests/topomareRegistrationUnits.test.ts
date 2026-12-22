import assert from 'node:assert/strict';
import {test} from 'vitest';
import { configuredRegistrationUnits } from '../src/platform/integrations/topomareBrowserRegistration/units';

test('registration publishes the serving community ID, even after its Bot Profile changes', async () => {
  const calls: string[] = [];
  const units = await configuredRegistrationUnits({
    installationId: 'connector',
    pluginLoaded: true,
    listProfiles: async () => [
      { profileId: 'new-profile', kind: 'GROUP_BUNDLE', name: 'New profile' },
      { profileId: 'other-profile', kind: 'GROUP_BUNDLE', name: 'Other profile' },
      { profileId: 'unused-profile', kind: 'GROUP_BUNDLE', name: 'Unused profile' }
    ],
    actingChats: async () => [
      { chatId: 'one', botProfileId: 'new-profile', unitId: 'community', unitName: 'Community', isUnitRoot: true },
      { chatId: 'two', botProfileId: 'new-profile', unitId: 'community', unitName: 'Community', isUnitRoot: false },
      { chatId: 'three', botProfileId: 'other-profile', unitId: 'other-unit', unitName: 'Other unit', isUnitRoot: true }
    ],
    resolveConfig: async profileId => {
      calls.push(profileId);
      return { enabled: true, websiteAccountAccess: profileId === 'new-profile' };
    }
  });
  assert.deepEqual(units, [{ installationId: 'connector', unitId: 'community', label: 'Community' }]);
  assert.deepEqual(calls, ['new-profile', 'other-profile']);
});

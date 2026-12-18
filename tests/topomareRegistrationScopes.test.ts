import assert from 'node:assert/strict';
import test from 'node:test';
import { configuredRegistrationScopes } from '../src/platform/integrations/topomareBrowserRegistration/scopes';

test('registration publishes the serving community ID, even after its Bot Profile changes', async () => {
  const calls: string[] = [];
  const scopes = await configuredRegistrationScopes({
    installationId: 'connector',
    pluginLoaded: true,
    listProfiles: async () => [
      { scopeId: 'new-profile', kind: 'GROUP_BUNDLE', name: 'New profile' },
      { scopeId: 'other-profile', kind: 'GROUP_BUNDLE', name: 'Other profile' },
      { scopeId: 'unused-profile', kind: 'GROUP_BUNDLE', name: 'Unused profile' }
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
  assert.deepEqual(scopes, [{ installationId: 'connector', scopeId: 'community', label: 'Community' }]);
  assert.deepEqual(calls, ['new-profile', 'other-profile']);
});

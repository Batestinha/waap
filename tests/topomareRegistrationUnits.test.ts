import assert from 'node:assert/strict';
import { UnitResolver } from '../src/platform/governance/units/unitResolver';
import {test, vi} from 'vitest';
import { configuredRegistrationUnits } from '../src/platform/integrations/topomareBrowserRegistration/units';

test('registration publishes the serving community ID, even after its Bot Profile changes', async () => {
  const calls: string[] = [];
  const units = await configuredRegistrationUnits({
    installationId: 'connector',
    pluginLoaded: true,
    registrationChats: async () => [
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

test('one coverage query restricts registration to this binding and enabled, non-global profiles', async () => {
  const findMany = vi.fn().mockResolvedValue([{ unitId: 'u', botProfileId: 'p', rootChatId: 'chat',
    unit: { name: 'Group' }, group: { chatId: 'chat' } }]);
  const db = { unitCoverage: { findMany } } as never;
  const resolver = new UnitResolver(db, 'serving-binding');
  assert.deepEqual(await resolver.registrationChats('website'), [
    { unitId: 'u', botProfileId: 'p', chatId: 'chat', unitName: 'Group', isUnitRoot: true }
  ]);
  assert.deepEqual(findMany.mock.calls[0]![0].where, {
    group: { runtimeBindingId: 'serving-binding', enrollmentStatus: 'ENROLLED', standsAside: false },
    botProfile: { kind: { not: 'GLOBAL' }, pluginInstances: { some: { pluginId: 'website', enabled: true } } }
  });
  assert.deepEqual(await resolver.registrationChats(''), []);
  assert.deepEqual(await new UnitResolver(db, '').registrationChats('website'), []);
  assert.equal(findMany.mock.calls.length, 1);
  await resolver.actingChats();
  assert.deepEqual(findMany.mock.calls[1]![0].where, { group: { runtimeBindingId: 'serving-binding' } });
});

test('registration rechecks access on every call and avoids querying when disabled', async () => {
  const registrationChats = vi.fn(async () => [
    { chatId: 'one', botProfileId: 'p', unitId: 'u', unitName: 'Group', isUnitRoot: true }
  ]);
  const resolveConfig = vi.fn().mockResolvedValueOnce({ enabled: true, websiteAccountAccess: true })
    .mockResolvedValueOnce({ enabled: false, websiteAccountAccess: true });
  const input = { installationId: 'connector', pluginLoaded: true, registrationChats, resolveConfig };
  assert.deepEqual(await configuredRegistrationUnits({ ...input, pluginLoaded: false }), []);
  assert.deepEqual(await configuredRegistrationUnits({ ...input, installationId: undefined }), []);
  assert.equal(registrationChats.mock.calls.length, 0);
  assert.equal((await configuredRegistrationUnits(input)).length, 1);
  assert.deepEqual(await configuredRegistrationUnits(input), []);
  assert.equal(registrationChats.mock.calls.length, 2);
});

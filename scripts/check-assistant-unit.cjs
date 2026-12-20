'use strict';
// Run with a verified assistant installation in an isolated release fixture.
// Only roster reads and the configuration store are simulated.
const assert = require('node:assert/strict');
const path = require('node:path');
const { PolicyEngine } = require('../dist/src/platform/governance/authz/policyEngine.js');

async function check(directory) {
  const assistant = require(path.resolve(directory, 'dist/index.js')).default;
  const provider = assistant.bindConversation({});
  const unitId = 'community';
  const actorIdentityId = 'member';
  const profileId = 'profile';
  const test = async (member, allowedPeopleByUnit) => {
    const config = { enabled: true, access: { allowScopeMemberMentions: true, allowedPeopleByUnit } };
    const seen = [];
    const engine = Object.create(PolicyEngine.prototype);
    engine.providers = {
      plugins: [assistant],
      enabledConfig: async (id, unit) => {
        seen.push([id, unit]);
        return unit === unitId ? { config } : null;
      },
      databases: () => undefined
    };
    engine.access = {
      hasCurrentManagedGroupMembershipForIdentity: async input => member && input.identityId === actorIdentityId && input.unitId === unitId,
      getAccessPlanesForIdentity: async () => member ? ['group_member'] : []
    };
    const result = await provider.explainManagedAssistantAccess({
      actorIdentityId, unitId, config, explainPermission: input => engine.explainIdentity(input)
    });
    assert.deepEqual(seen, [['official.nl-assistant', unitId]]);
    return result.allowed;
  };
  assert.equal(await test(true, {}), true);
  assert.equal(await test(false, {}), false);
  assert.equal(await test(true, { [unitId]: { member: null }, [profileId]: {} }), true);
  assert.equal(await test(true, { [unitId]: {}, [profileId]: { member: null } }), false);
  console.log('Verified packaged assistant membership and unit-specific access.');
}
if (require.main === module) check(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { check };

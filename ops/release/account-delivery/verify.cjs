const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { loadAccountDeployment } = require('/app/dist/src/platform/integrations/deploymentAdapter.js');
const { decision } = require('/app/dist/src/platform/integrations/accountDelivery.js');
const deployment = loadAccountDeployment(process.env.WABP_ACCOUNT_DEPLOYMENT_SHA256);
assert.equal(typeof deployment.register, 'function');
assert.equal(deployment.pluginSha256, createHash('sha256').update(fs.readFileSync('/mnt/provider.tgz')).digest('hex'));
require('node:child_process').execFileSync('tar', ['xzf', '/mnt/provider.tgz', '-C', '/tmp']);
const provider = require('/tmp/package').default;
const id = 'official.integration-manager';
assert.equal(provider.manifest.pluginId, id);
assert.equal(require('/tmp/package/package.json').version, '1.13.4');
for (const locale of ['en', 'pt-PT']) {
  const check = (purpose, denied = false, separate = false) => decision(provider, id, {
    purpose, locale, scopeEnabled: true, eligibleMember: true, independentEnabled: false,
    explicitGrant: false, denied, separate
  });
  assert.equal(check('readiness').action, 'allow');
  assert.equal(check('readiness', true), undefined);
  for (const purpose of ['login', 'registration', 'recovery']) {
    assert.equal(check(purpose).action, 'combined');
    assert.equal(check(purpose, false, true).action, 'separate');
    assert.equal(check(purpose, true), undefined);
  }
}
console.log('Verified account adapter, provider archive and account delivery decisions');

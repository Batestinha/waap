const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compactManifest, serialize } = require('./compact-plugin-console.cjs');

test('only remove defaults and derived identities without consumers', () => {
  const pluginId = 'example.sample';
  const base = { pluginId, path: 'a', id: 'plugin.example.sample.a', configurable: true, dangerous: false,
    sensitivity: { sensitive: false, redact: 'none' }, relatedCommandIds: [], relatedActionIds: [] };
  const secret = { path: 'b', pluginId: 'other.owner', id: 'custom.id', configurable: false, dangerous: true,
    sensitivity: { sensitive: true, redact: 'full' }, relatedCommandIds: ['cmd'], relatedActionIds: ['act'] };
  const input = { pluginId, operatorConsole: { controls: [base, secret] } };
  const result = compactManifest(input);
  assert.deepEqual(result.operatorConsole.controls, [{ path: 'a' }, secret]);
  assert.deepEqual(compactManifest(result), result);
  assert.deepEqual(JSON.parse(serialize(result)), result);
  assert.equal(base.pluginId, pluginId);
  input.integrations = [{ feature: { controlIds: [base.id] } }];
  assert.equal(compactManifest(input).operatorConsole.controls[0].id, base.id);
});

test('preserve settings and nested control links, plus manifests without a console', () => {
  const pluginId = 'example.sample';
  const id = 'plugin.example.sample.setting';
  const input = { pluginId, operatorConsole: { controls: [{ path: 'setting', id }],
    settings: { sections: [{ controlIds: [id] }] } } };
  assert.deepEqual(compactManifest(input), input);
  assert.deepEqual(compactManifest({ pluginId }), { pluginId });
});

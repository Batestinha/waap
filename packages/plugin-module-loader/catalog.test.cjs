const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { importPluginModule } = require('./index.cjs');

test('native imports share one immutable filled icon catalog', async () => {
  const key = Symbol.for('@waaps/plugin-sdk/material-icons/v1');
  const file = require.resolve('./material-icons.json');
  assert.equal(require.cache[file], undefined);
  const shapes = globalThis[key];
  assert.equal(Object.keys(shapes).length, 2164);
  assert.match(shapes.WavingHand, /<path/);
  assert.equal(shapes, require(file).icons);
  assert.ok(Object.isFrozen(shapes));
  assert.equal(Object.getOwnPropertyDescriptor(globalThis, key).configurable, false);
  await importPluginModule(path.resolve(__dirname, 'index.cjs'));
  assert.equal(globalThis[key], shapes);
});

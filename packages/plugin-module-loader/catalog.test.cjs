const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { importPluginModule } = require('./index.cjs');

test('native imports share one immutable symbolic icon catalog', async () => {
  const key = Symbol.for('@waaps/plugin-sdk/adwaita-icons/v1');
  const file = require.resolve('./adwaita-icons.json');
  assert.equal(require.cache[file], undefined);
  const shapes = globalThis[key];
  assert.ok(Object.keys(shapes).length > 300);
  assert.ok(Object.values(shapes).every(shape => shape.startsWith('<g transform="scale(1.5)">') && shape.length <= 20000));
  assert.match(shapes.WavingHand, /<path/);
  assert.equal(shapes, require(file).icons);
  assert.ok(Object.isFrozen(shapes));
  assert.equal(Object.getOwnPropertyDescriptor(globalThis, key).configurable, false);
  await importPluginModule(path.resolve(__dirname, 'index.cjs'));
  assert.equal(globalThis[key], shapes);
});

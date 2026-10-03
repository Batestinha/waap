import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../packages/plugin-sdk/', import.meta.url));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
let checked = 0;
for (const [subpath, entry] of Object.entries(pkg.exports)) {
  assert.equal(typeof entry, 'object', `SDK export ${subpath} needs explicit JavaScript and type entrypoints`);
  assert.match(entry.default, /^\.\/dist\/[a-z0-9-]+\.js$/u);
  assert.match(entry.types, /^\.\/dist\/[a-z0-9-]+\.d\.ts$/u);
  for (const relative of [entry.default, entry.types]) {
    assert.ok((await stat(path.join(root, relative))).isFile(), `SDK export does not exist: ${relative}`);
  }
  if (subpath !== '.') {
    assert.deepEqual(pkg.typesVersions?.['*']?.[subpath.slice(2)], [entry.types.slice(2)],
      `SDK export ${subpath} must also resolve with TypeScript moduleResolution=Node`);
  } else {
    assert.equal(pkg.types, entry.types.slice(2));
    assert.equal(pkg.main, entry.default.slice(2));
  }
  checked++;
}
console.log(`Verified JavaScript and both TypeScript resolution modes for ${checked} SDK exports.`);

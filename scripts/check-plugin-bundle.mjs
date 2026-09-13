import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundled = ['doas', 'nl-assistant'];
const directories = relative => readdirSync(path.join(root, relative), { withFileTypes: true })
  .filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name).sort();
assert.deepEqual(directories('src/plugins/official'), bundled, 'Only the declared bundled plugins may ship in WABP');
assert.equal(existsSync(path.join(root, 'src/plugins/official-catalog')), false, 'Optional catalog payloads must be fetched from WABS');
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.equal(manifest.dependencies['geo-tz'], undefined, 'Geocoding data belongs to its optional provider');
const namespaces = ['core', ...bundled.map(name => `official.${name}`)];
const pack = JSON.parse(readFileSync(path.join(root, 'language-packs/pt-PT/language-pack.json'), 'utf8'));
assert.deepEqual([...pack.namespaces].sort(), namespaces.sort());
const catalogs = readdirSync(path.join(root, 'language-packs/pt-PT'))
  .filter(name => name.startsWith('official.') && name.endsWith('.json')).sort();
assert.deepEqual(catalogs, bundled.map(name => `official.${name}.json`));
if (process.argv.includes('--compiled') || process.argv.includes('--image')) {
  assert.deepEqual(directories('dist/src/plugins/official'), bundled, 'Compiled output retains optional implementations');
  assert.equal(existsSync(path.join(root, 'dist/src/plugins/official-catalog')), false);
  assert.equal(existsSync(path.join(root, 'node_modules/geo-tz')), false);
}
if (process.argv.includes('--image')) {
  for (const relative of ['.cache', 'tests', 'ops/historical']) {
    assert.equal(existsSync(path.join(root, relative)), false, `Development inputs were copied into the image: ${relative}`);
  }
}
console.log('WABP contains only DOAS and NL Assistant; optional implementations, translations and geocoding data are external.');

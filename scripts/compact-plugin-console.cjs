#!/usr/bin/env node
// Compact the existing wire format. Keep explicit identifiers used by
// placements, integration switches and settings. Never infer permissions.
const fs = require('node:fs');
const { isDeepStrictEqual: same } = require('node:util');

function compactManifest(source) {
  const manifest = structuredClone(source);
  const { pluginId, operatorConsole: ui } = manifest;
  if (!ui) return manifest;
  const references = new Set();
  JSON.stringify({ ...manifest, operatorConsole: { ...ui, controls: ui.controls?.map(({ id, ...c }) => c) } },
    (_, value) => {
      if (typeof value === 'string' && value.startsWith('plugin.')) references.add(value);
      return value;
    });
  for (const control of ui.controls ?? []) {
    if (control.pluginId === pluginId) delete control.pluginId;
    if (control.id === `plugin.${pluginId}.${control.path}` && !references.has(control.id)) delete control.id;
    if (control.configurable === true) delete control.configurable;
    if (control.dangerous === false) delete control.dangerous;
    if (same(control.sensitivity, { sensitive: false, redact: 'none' })) delete control.sensitivity;
    for (const field of ['relatedActionIds', 'relatedCommandIds']) {
      if (same(control[field], [])) delete control[field];
    }
  }
  return manifest;
}

function serialize(manifest) {
  // One line per control keeps the rest of the manifest readable and diffs local.
  const text = JSON.stringify(manifest, null, 2);
  const controls = manifest.operatorConsole?.controls;
  if (!controls?.length) return text + '\n';
  const start = text.indexOf('\n    "controls": [', text.indexOf('\n  "operatorConsole": {'));
  if (start < 0) throw new Error('Expected operatorConsole.controls');
  const end = text.indexOf('\n    ]', start);
  const result = text.slice(0, start) + '\n    "controls": [\n' +
    controls.map(c => '      ' + JSON.stringify(c)).join(',\n') + text.slice(end) + '\n';
  if (!same(JSON.parse(result), manifest)) throw new Error('Serialization changed the plugin contract');
  return result;
}

module.exports = { compactManifest, serialize };
if (require.main === module) {
  for (const path of process.argv.slice(2)) {
    const source = fs.readFileSync(path, 'utf8');
    const result = serialize(compactManifest(JSON.parse(source)));
    if (result !== source) fs.writeFileSync(path, result);
  }
}

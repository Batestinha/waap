#!/usr/bin/env node
// Core code that depends on an upstream (WhatsApp Web, Chromium, whatsmeow, a provider API, ...) belongs to a
// component declared in ops/upstream-components.json. This check is a ratchet: it fails when core code outside
// such a component starts using an upstream, or calls a host the registry does not know.
// Plugins (src/plugins) are developed independently and are not scanned. See docs/upstream-components.md.
//
//   node scripts/check-upstream-boundary.mjs           # check
//   node scripts/check-upstream-boundary.mjs --update  # rewrite the baseline after removing a use
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { enforceRatchet, sourceFiles } from './lib/ratchet.mjs';
import { readRegistry, registryProblems, undeclaredUses } from './lib/upstreamComponents.mjs';

const root = process.cwd();
const registry = readRegistry(root);
const problems = registryProblems(registry);
if (problems.length > 0) {
  console.error('ops/upstream-components.json is not valid:');
  for (const line of problems) console.error(`  ${line}`);
  process.exit(1);
}

const counts = {};
for (const file of sourceFiles(root, ['src'])) {
  if (file.startsWith('src/plugins/')) continue;
  const uses = undeclaredUses(registry, file, readFileSync(join(root, file), 'utf8'));
  if (Object.keys(uses).length > 0) counts[file] = uses;
}

enforceRatchet({
  root,
  baselinePath: join(root, 'scripts/upstream-boundary.baseline.json'),
  counts,
  grownHelp: [
    'Core code uses an upstream outside a declared component. Move it into one, or declare the component or host',
    'in ops/upstream-components.json (docs/upstream-components.md):'
  ],
  shrunkHelp: ['Undeclared upstream uses went down. Lock that in with `node scripts/check-upstream-boundary.mjs --update`:'],
  success: (files) => `Upstream boundary holds (${registry.components.length} components, ${files} files still on the baseline).`
});

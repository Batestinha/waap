import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compareCounts } from '../lib/ratchet.mjs';
import { componentsFor, globToRegExp, readRegistry, registryProblems, undeclaredUses } from '../lib/upstreamComponents.mjs';

const root = new URL('../..', import.meta.url).pathname;
const registry = readRegistry(root);
const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
// Every name inside {a,b} must exist, not just one of them.
const alternatives = (path) => {
  const group = /\{([^}]*)\}/.exec(path);
  return group ? group[1].split(',').map((name) => path.replace(group[0], name)) : [path];
};
const ids = (file) => componentsFor(registry, file).map((component) => component.id);

test('the registry is valid and every path matches a tracked file', () => {
  assert.deepEqual(registryProblems(registry), []);
  for (const component of registry.components) {
    for (const path of component.paths.flatMap(alternatives)) {
      const pattern = globToRegExp(path);
      assert.ok(tracked.some((file) => pattern.test(file)), `${component.id}: ${path} matches nothing`);
    }
    for (const path of [...component.repairPaths ?? [], ...component.repairTestPaths ?? []]) {
      const pattern = new RegExp(`^(?:${path})$`);
      assert.ok(tracked.some((file) => pattern.test(file)), `${component.id}: ${path} matches nothing`);
    }
  }
});

test('every offline compatibility suite belongs to exactly one component', () => {
  const source = readFileSync(new URL('../../src/platform/webCompatibility/suites.ts', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('webCompatibilitySuites'), source.indexOf('\n};'));
  const suites = [...block.matchAll(/^ {2}'([^']+)': \[/gm)].map((match) => match[1]).sort();
  assert.ok(suites.length >= 13);
  assert.deepEqual(registry.components.flatMap((component) => component.offlineSuites).sort(), suites);
});

test('plugins can never be registered', () => {
  const changed = structuredClone(registry);
  changed.components[0].paths.push('src/plugins/official/example/**');
  assert.match(registryProblems(changed).join('\n'), /plugins are developed independently/);
});

test('core files that stay in core belong to no component', () => {
  for (const file of ['transport/transportTypes.ts', 'transport/router.ts', 'transport/groupControlGovernor.ts',
    'transport/messageLedger.ts', 'webCompatibility/monitor.ts', 'webCompatibility/report.ts']) {
    assert.ok(tracked.includes(`src/platform/${file}`), `${file} moved`);
    assert.deepEqual(ids(`src/platform/${file}`), [], file);
  }
  assert.deepEqual(ids('src/platform/operatorConsole/whatsappWebCompact.ts'), ['web-viewer']);
  assert.deepEqual(ids('src/platform/transport/whatsmeowRpcAdapter.ts'), ['transport-adapters']);
});

test('new upstream uses outside a component are counted', () => {
  const core = 'src/platform/jobs/example.ts';
  assert.deepEqual(undeclaredUses(registry, core, "import puppeteer from 'puppeteer';\nconst b = require('whatsapp-web.js/src/x');"),
    { chromium: 1, 'whatsapp-web.js': 1 });
  assert.deepEqual(undeclaredUses(registry, core, "page.goto('https://web.whatsapp.com/'); window.Store; 'WAWebChat'"), { 'whatsapp-web': 3 });
  assert.deepEqual(undeclaredUses(registry, core, "fetch('https://api.openai.com/v1'); fetch('https://api.new-vendor.com/x')"),
    { 'ai-apis': 1, 'unknown-host:api.new-vendor.com': 1 });
  assert.deepEqual(undeclaredUses(registry, core, "'https://waap.topomare.de/x https://www.w3.org/2000/svg'"), {});
});

test('a component may use only the upstreams it declares', () => {
  const search = 'src/platform/nlAssistant/webSearch.ts';
  assert.deepEqual(undeclaredUses(registry, search, "fetch('https://api.exa.ai/search')"), {});
  assert.deepEqual(undeclaredUses(registry, search, "import puppeteer from 'puppeteer'"), { chromium: 1 });
});

test('the ratchet reports growth and shrinkage', () => {
  assert.deepEqual(compareCounts({ a: { x: 1 }, b: { y: 1 } }, { a: { x: 2 } }), { grown: ['a: x 1 → 2'], shrunk: ['b: y 1 → 0'] });
});

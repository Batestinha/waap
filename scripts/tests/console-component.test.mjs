import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tool = path.join(sourceRoot, 'scripts/console-component.cjs');
const component = createRequire(import.meta.url)(tool);

const declaration = {
  schemaVersion: 'wabp.console-component.v1',
  owned: ['src/console/**', 'console.config.ts'],
  shared: ['src/console/sharedWithBots.ts'],
  inert: ['docs/**', 'tests/**', '**/*.md'],
  runtimeEntryPoints: ['src/runtime/**/*.ts'],
  contract: {
    database: ['prisma/schema.prisma'],
    runtimeApi: ['src/runtime/http.ts', 'src/console/bridge.ts'],
    lifecycleBroker: ['src/console/broker.ts'],
    plugins: ['packages/sdk/**']
  }
};

const files = {
  'ops/release/console-component.json': `${JSON.stringify(declaration, null, 2)}\n`,
  'prisma/schema.prisma': 'model A { id Int @id }\n',
  'src/runtime/main.ts': "import { serve } from './http';\nimport { shared } from '../console/sharedWithBots';\nserve(shared);\n",
  'src/runtime/http.ts': "export function serve(value: unknown) { return value; }\n",
  'src/console/sharedWithBots.ts': "export const shared = 1;\n",
  'src/console/bridge.ts': "export const bridge = 'v1';\n",
  'src/console/broker.ts': "export const broker = 'v1';\n",
  'src/console/page.tsx': "export const title = 'Accounts';\n",
  'packages/sdk/index.ts': "export const api = '1';\n",
  'console.config.ts': 'export default {};\n',
  'docs/console.md': '# Console\n'
};

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function repository(t) {
  const repo = await mkdtemp(path.join(tmpdir(), 'wabp-console-component-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  await write(repo, files);
  return { repo, base: commit(repo, 'base') };
}

async function write(repo, changes) {
  for (const [file, content] of Object.entries(changes)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), content);
  }
}

function commit(repo, message) {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

test('ownership with --repo checks imports in the working files', async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), 'wabp-console-ownership-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await write(repo, { ...files, 'src/runtime/main.ts': "import '../console/page';\n" });
  const check = async () => {
    const logPath = path.join(repo, 'ownership.log');
    const log = await open(logPath, 'w');
    try {
      const { status } = spawnSync(process.execPath, [tool, 'ownership', '--repo', repo], { stdio: ['ignore', log.fd, log.fd] });
      return { status, output: await readFile(logPath, 'utf8') };
    } finally { await log.close(); }
  };
  const invalid = await check();
  assert.equal(invalid.status, 2);
  assert.match(invalid.output, /src\/runtime\/main\.ts -> src\/console\/page\.tsx/);
  await write(repo, { 'src/runtime/main.ts': files['src/runtime/main.ts'] });
  const valid = await check();
  assert.equal(valid.status, 0, valid.output);
});

async function changeOf(t, changes) {
  const { repo, base } = await repository(t);
  await write(repo, changes);
  commit(repo, 'change');
  return component.change(repo, base);
}

test('a change to the console alone, with documentation, is a console release', async (t) => {
  const result = await changeOf(t, {
    'src/console/page.tsx': "export const title = 'WhatsApp accounts';\n",
    'docs/console.md': '# The console\n',
    'tests/page.test.ts': 'test();\n'
  });
  assert.equal(result.eligible, true);
  assert.deepEqual(result.changed, ['src/console/page.tsx']);
  assert.deepEqual(result.inert, ['docs/console.md', 'tests/page.test.ts']);
  assert.deepEqual(result.outside, []);
  assert.deepEqual(result.contracts, []);
});

test('a change outside the console, or to a file the bots load, needs a release', async (t) => {
  for (const [file, content] of [
    ['src/runtime/main.ts', "import { serve } from './http';\nserve(2);\n"],
    ['src/console/sharedWithBots.ts', 'export const shared = 2;\n'],
    ['package.json', '{}\n']
  ]) {
    const result = await changeOf(t, { [file]: content, 'src/console/page.tsx': "export const title = 'x';\n" });
    assert.equal(result.eligible, false, file);
    assert.deepEqual(result.outside, [file]);
  }
});

test('a console file in a contract keeps the contract, or needs a release', async (t) => {
  const result = await changeOf(t, { 'src/console/broker.ts': "export const broker = 'v2';\n" });
  assert.equal(result.eligible, false);
  assert.deepEqual(result.outside, []);
  assert.deepEqual(result.contracts, ['lifecycleBroker']);
  const bridge = await changeOf(t, { 'src/console/bridge.ts': "export const bridge = 'v2';\n" });
  assert.deepEqual(bridge.contracts, ['runtimeApi']);
});

test('the declaration cannot widen what a console release may change', async (t) => {
  const wider = { ...declaration, owned: [...declaration.owned, 'packages/**', 'ops/release/*.json'] };
  const result = await changeOf(t, {
    'ops/release/console-component.json': `${JSON.stringify(wider)}\n`,
    'packages/sdk/index.ts': "export const api = '2';\n"
  });
  assert.equal(result.eligible, false);
  assert.deepEqual(result.outside, ['ops/release/console-component.json', 'packages/sdk/index.ts']);
  // Owning a file the bots load is refused outright.
  const runtime = await changeOf(t, {
    'ops/release/console-component.json': `${JSON.stringify({ ...declaration, owned: [...declaration.owned, 'src/runtime/**'] })}\n`
  }).catch((error) => error);
  assert.match(runtime.message, /loaded outside the console/u);
});

test('a file the console owns may not be loaded by the bots', async (t) => {
  const { repo } = await repository(t);
  await write(repo, { 'src/runtime/main.ts': "import { title } from '../console/page';\nexport const shown = title;\n" });
  commit(repo, 'runtime imports a console page');
  assert.throws(() => component.ownership(component.gitTree(repo, 'HEAD')),
    /src\/runtime\/main\.ts -> src\/console\/page\.tsx/u);
  const cli = spawnSync(process.execPath, [tool, 'change', '--repo', repo, '--base', 'HEAD~1'], { encoding: 'utf8' });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /loaded outside the console/u);
});

test('the fingerprint is the same for a directory and its commit, and names every axis', async (t) => {
  const { repo } = await repository(t);
  const fromCommit = component.contract(component.gitTree(repo, 'HEAD'));
  const fromDirectory = component.contract(component.directoryTree(repo));
  assert.deepEqual(fromCommit, fromDirectory);
  assert.deepEqual(Object.keys(fromCommit.axes).sort(), [...component.AXES].sort());
  assert.match(fromCommit.sha256, /^[0-9a-f]{64}$/u);
  await write(repo, { 'packages/sdk/index.ts': "export const api = '2';\n" });
  const changed = component.contract(component.directoryTree(repo));
  assert.notEqual(changed.axes.plugins.sha256, fromCommit.axes.plugins.sha256);
  assert.equal(changed.axes.database.sha256, fromCommit.axes.database.sha256);
});

test('a contract that names no file is refused', async (t) => {
  const { repo } = await repository(t);
  const broken = { ...declaration, contract: { ...declaration.contract, database: ['prisma/missing.prisma'] } };
  await write(repo, { 'ops/release/console-component.json': JSON.stringify(broken) });
  assert.throws(() => component.contract(component.directoryTree(repo)), /prisma\/missing\.prisma names no file/u);
});

test('WABP declares a console no bot loads, and all four contracts', async () => {
  const tree = component.directoryTree(sourceRoot);
  const ownership = component.ownership(tree);
  assert.ok(ownership.owned > 100, 'the console owns its server and client');
  assert.ok(ownership.runtimeFiles > 200, 'the import scan follows the runtime');
  const fingerprint = component.contract(tree);
  for (const axis of component.AXES) assert.ok(fingerprint.axes[axis].files > 0, axis);
  const owned = component.owned(tree);
  assert.ok(owned.includes('src/platform/operatorConsole/client/src/main.tsx'));
  assert.ok(!owned.includes('src/platform/operatorConsole/whatsappOperations.ts'), 'the bots load it');
  const declared = JSON.parse(await readFile(path.join(sourceRoot, 'ops/release/console-component.json'), 'utf8'));
  for (const file of declared.shared) assert.ok(tree.has(file), `${file} exists`);
});

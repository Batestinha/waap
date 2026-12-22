import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, mkdir, lstat, writeFile, access } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const lock = JSON.parse(await readFile(path.join(root, 'tests/fixtures/official-plugins.lock.json'), 'utf8'));
const destination = path.join(root, '.cache/official-plugin-tests');
// An operator can supply a read-only mirror of the pinned inputs when a
// historical repository or release has moved. Never reuse its node_modules.
const mirror = process.env.WAAP_TEST_FIXTURE_CACHE && path.resolve(process.env.WAAP_TEST_FIXTURE_CACHE);
const hash = value => createHash('sha256').update(value).digest('hex');
const environment = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_NO_REPLACE_OBJECTS: '1' };
const git = (cwd, args) => execFileSync('git', ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
  '-c', 'core.autocrlf=false', '-c', 'protocol.file.allow=never', ...args], { cwd, env: environment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim();

// Use the same Git transport as this WAAP checkout. No credentials enter the lock.
function authenticatedSource(url) {
  let origin;
  try { origin = git(root, ['remote', 'get-url', 'origin']); } catch { /* HTTPS for source archives. */ }
  return origin?.startsWith('git@github.com:') ? url.replace('https://github.com/', 'git@github.com:') : url;
}

assert.equal(lock.schemaVersion, 1);
// Only executable fixtures need dependencies and a verified archive.
assert.equal(lock.plugins.filter(plugin => !plugin.sourceOnly).length, 5);
assert.equal(new Set(lock.plugins.map(plugin => plugin.directory)).size, lock.plugins.length);
await mkdir(destination, { recursive: true });
assert.equal((await lstat(destination)).isSymbolicLink(), false);
for (const plugin of lock.plugins) {
  assert.match(plugin.directory, /^[a-z]+(?:-[a-z]+)*$/u);
  assert.equal(plugin.pluginId, `official.${plugin.directory}`);
  assert.equal(plugin.repository, `https://github.com/Batestinha/waap-plugin-${plugin.directory}.git`);
  assert.match(plugin.commit, /^[a-f0-9]{40}$/u);
  assert.match(plugin.tree, /^[a-f0-9]{40}$/u);
  assert.match(plugin.packageLockSha256, /^[a-f0-9]{64}$/u);
  const checkout = path.join(destination, plugin.directory);
  await mkdir(checkout, { recursive: true });
  assert.equal((await lstat(checkout)).isSymbolicLink(), false);
  try { await access(path.join(checkout, '.git')); }
  catch { git(checkout, ['init', '--quiet']); }
  // An interrupted download can leave an initialized checkout without a HEAD.
  let hasHead = true;
  try { git(checkout, ['rev-parse', '--verify', 'HEAD']); } catch { hasHead = false; }
  if (!hasHead) {
    const local = mirror && path.join(mirror, plugin.directory);
    const cached = local && await access(path.join(local, '.git')).then(() => true, () => false);
    if (!cached && environment.npm_config_offline === 'true') throw new Error('Missing offline fixture: ' + plugin.directory);
    const source = cached ? pathToFileURL(local).href : authenticatedSource(plugin.repository);
    git(checkout, [...(cached ? ['-c', 'protocol.file.allow=always'] : []),
      'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--depth=1', source, plugin.commit]);
    assert.equal(git(checkout, ['rev-parse', 'FETCH_HEAD']), plugin.commit);
    git(checkout, ['checkout', '--quiet', '--detach', plugin.commit]);
  }
  assert.equal(git(checkout, ['rev-parse', 'HEAD']), plugin.commit, `Fixture ${plugin.directory} has a different commit; retain it and prepare a new cache for the new lock`);
  assert.equal(git(checkout, ['rev-parse', 'HEAD^{tree}']), plugin.tree);
  assert.equal(git(checkout, ['status', '--porcelain', '--untracked-files=no']), '', `Fixture ${plugin.directory} has edited source`);
  assert.equal(hash(await readFile(path.join(checkout, 'package-lock.json'))), plugin.packageLockSha256);
  const marker = path.join(checkout, 'node_modules/.wabs-fixture-lock');
  let prepared = false;
  try { prepared = (await readFile(marker, 'utf8')).trim() === plugin.packageLockSha256; } catch { /* First preparation. */ }
  if (!prepared && !plugin.sourceOnly) {
    // npm's own CLI avoids shell command composition on Windows. Script hooks are disabled.
    const npmCli = process.env.npm_execpath;
    assert.ok(npmCli?.endsWith('npm-cli.js'), 'Run this script through npm run test:fixtures');
    execFileSync(process.execPath, [npmCli, 'ci', '--ignore-scripts', '--no-fund', '--no-audit'],
      { cwd: checkout, env: environment, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    await writeFile(marker, plugin.packageLockSha256+'\n');
  }
  console.log(`Prepared ${plugin.pluginId} ${plugin.version} at ${plugin.commit.slice(0, 12)}`);
}
if (!process.argv.includes('--sources-only')) {
  assert.match(lock.registry.commit, /^[a-f0-9]{40}$/u);
  assert.equal(lock.registry.url, `https://raw.githubusercontent.com/Batestinha/waaps/${lock.registry.commit}/index.json`);
  const index = path.join(destination, 'index.json');
  let bytes;
  try { bytes = await readFile(index); } catch { /* First preparation. */ }
  if (!bytes && mirror) {
    bytes = await readFile(path.join(mirror, 'index.json'));
    assert.equal(hash(bytes), lock.registry.sha256);
    await writeFile(index, bytes, { flag: 'wx' });
  }
  if (!bytes || hash(bytes) !== lock.registry.sha256) {
    assert.notEqual(environment.npm_config_offline, 'true', 'Missing offline registry fixture');
    const response = await fetch(lock.registry.url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, 200);
    const chunks = []; let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length; assert.ok(size <= 8 * 1024 * 1024, 'Registry fixture exceeds its byte budget');
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
    assert.equal(hash(bytes), lock.registry.sha256);
    await writeFile(index, bytes);
  }
  assert.equal(hash(bytes), lock.registry.sha256);
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli?.endsWith('npm-cli.js'), 'Run this script through npm run test:fixtures');
  execFileSync(process.execPath, [npmCli, 'exec', '--', 'tsx', 'scripts/prepare-official-plugin-test-archives.ts'], {
    cwd: root, stdio: 'inherit', timeout: 300_000,
    env: { ...environment, DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1',
      SECRET_ENCRYPTION_KEY: '0'.repeat(64), BOT_ENV_FILE: '/dev/null' }
  });
}

// Freeze the pre-adoption behavior for regression tests. Never ship this historical source in the runtime image.
const revision = 'f80ebd38b061430ecf4e76484ec56c76ab8d608d';
const tree = '340770234e91f09b2172a0092e91992b5c10d95d';
const historical = path.join(destination, 'legacy-assistant');
await mkdir(historical, { recursive: true });
assert.equal((await lstat(historical)).isSymbolicLink(), false);
const object = revision + ':src/plugins/official/nl-assistant';
let repository = root;
try { git(root, ['rev-parse', '--verify', object]); }
catch {
  // The CI checkout step can read the pinned private tree without persisting credentials.
  repository = path.join(destination, 'historical-source');
  await mkdir(repository, { recursive: true });
  assert.equal((await lstat(repository)).isSymbolicLink(), false);
  try { git(repository, ['rev-parse', '--verify', object]); }
  catch {
    assert.notEqual(environment.npm_config_offline, 'true', 'Missing offline WAAP history for the assistant fixture');
    // For shallow local clones use the caller's normal Git authentication.
    git(repository, ['init', '--quiet']);
    git(repository, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--depth=1', authenticatedSource('https://github.com/Batestinha/waap.git'), revision]);
  }
}
assert.equal(git(repository, ['rev-parse', object]), tree);
for (const name of git(repository, ['ls-tree', '--name-only', tree]).split('\n')) {
  assert.match(name, /^[A-Za-z]+\.ts$/);
  const target = path.join(historical, name);
  const original = git(repository, ['show', object + '/' + name])
    .replaceAll('../../../platform/', '../../../src/platform/')
    .replaceAll('../../../adminBot/', '../../../src/adminBot/')
    .replaceAll("from '../shared'", "from '../../../src/plugins/official/shared'")
    .replaceAll("from '../author'", "from '../../../src/plugins/official/author'") + '\n';
  const contents = original
    // The pre-adoption assistant imported host internals. Keep its behaviour
    // and translate only the renamed host contracts in this generated copy.
    .replaceAll('scopeId: ctx.profileId', 'profileId: ctx.profileId')
    .replaceAll(/\bscopeId\b/g, 'unitId')
    .replaceAll('requireScopeId', 'requireUnitId')
    .replaceAll('resolveScopeLocale', 'resolveUnitLocale')
    .replaceAll('languagePackScopes', 'languagePackSubjects')
    .replaceAll('../../../../packages/plugin-sdk/', '../../../packages/plugin-sdk/')
    .replaceAll('scopeMember', 'unitMember')
    .replaceAll('assistantScopePersonality', 'assistantUnitPersonality')
    .replaceAll('AssistantScopePersonality', 'AssistantUnitPersonality')
    .replaceAll('plugin-scope-config', 'plugin-profile-config')
    .replaceAll('effective_scope', 'effective_unit')
    .replaceAll('requiresScopeMembership', 'requiresUnitMembership')
    .replaceAll('allowScopeMembersConfigPath', 'allowUnitMembersConfigPath')
    .replaceAll("scope: 'actor-chat'", "binding: 'actor-chat'");
  const existing = await readFile(target, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing === contents) continue;
  assert.ok(existing === undefined || existing === original, 'Edited historical assistant fixture: ' + name);
  if (existing !== undefined) {
    const stat = await lstat(target);
    assert.ok(stat.isFile() && stat.nlink === 1, 'Expected a regular generated file: ' + name);
  }
  await writeFile(target, contents, { flag: existing === undefined ? 'wx' : 'w' });
}

console.log('Official plugin integration inputs are ready outside the production bundle.');

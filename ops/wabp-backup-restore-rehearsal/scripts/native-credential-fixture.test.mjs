import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { withNativeBackupCredentialFixture } from './native-credential-fixture.mjs';

const USER = 'wabp_native_backup';
function fixture() {
  const calls = [], env = {
    WABP_REHEARSAL_MODE: 'fixture', COMPOSE_PROJECT_NAME: 'wabp-restore-rehearsal-20260909170000-abcd',
    DATABASE_URL: 'postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=public',
    WA_WHATSMEOW_STORE_DSN: 'postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=whatsmeow',
    REDIS_URL: 'redis://redis:6379/0', PGPASSWORD: 'must-not-reach-client', REDISCLI_AUTH: 'must-not-reach-client'
  };
  const ok = (stdout) => ({ status: 0, signal: null, stdout: `${stdout}\n`, stderr: '' });
  let currentUri, userPresent = false, readCount = 0;
  const state = { calls, env, uris: [], fail: '', readsDiffer: false, privateMode: 0o600, backupEnv: null };
  const injected = {
    env, platform: 'linux', exists: () => false,
    read: () => Buffer.from(state.readsDiffer && readCount++ > 0 ? 'changed' : 'synthetic helper bytes'),
    stat: (file) => ({ isFile: () => file.endsWith('.conf'), isSymbolicLink: () => false,
      isDirectory: () => !file.endsWith('.conf'), nlink: 1, mode: file.endsWith('.conf') ? state.privateMode : 0o700 }),
    credentials: {
      withPostgresCredentials(uri, consume) {
        currentUri = uri; state.uris.push(uri);
        return consume('service=wabp_backup', { PGSERVICEFILE: '/tmp/private-fixture/pg_service.conf' });
      },
      redisAuthentication(uri, childEnv) {
        assert.equal(new URL(uri).username, USER);
        return { args: ['--user', USER, '-u', 'redis://redis:6379/0'], env: { ...childEnv, REDISCLI_AUTH: 'native@redis:fixture' } };
      }
    },
    spawn(command, args, options) {
      calls.push({ command, args, options });
      assert.equal(options.timeout, 5000); assert.equal(options.maxBuffer, 65536);
      assert.equal(options.killSignal, 'SIGKILL');
      assert.equal(options.env.PGPASSWORD, undefined);
      for (const name of ['DATABASE_URL', 'WA_WHATSMEOW_STORE_DSN', 'REDIS_URL']) assert.equal(options.env[name], undefined);
      assert.ok(!args.some((arg) => arg.includes('native@redis:fixture')));
      if (args.includes('--version')) return ok(command === 'redis-cli' ? 'redis-cli 7.0.15' : `${command} (PostgreSQL) 16.15`);
      if (command === 'psql') {
        assert.ok(args.includes('service=wabp_backup'));
        if (currentUri.includes('password=wrong-synthetic-password')) return state.fail === 'postgres-password-accepted'
          ? ok('1') : { ...ok(''), status: 2, stderr: 'password authentication failed for user "wa_bot"' };
        if (currentUri.includes('sslmode=require')) return { ...ok(''), status: 2,
          stderr: state.fail === 'tls-unrelated' ? 'some other failure' : 'server does not support SSL, but SSL was required' };
        return ok(state.fail === 'postgres-values' ? 'wrong' : 'wa_bot|wa_bot|wabp+native|pg_catalog|f|160004');
      }
      if (args.includes('GETUSER')) return ok(userPresent || state.fail === 'existing-user' ? 'unexpected-user' : '');
      if (args.includes('SETUSER')) {
        userPresent = true;
        assert.equal(options.input, '>native@redis:fixture');
        return state.fail === 'create-user' ? { ...ok(''), status: 1 } : ok('OK');
      }
      if (args.includes('DELUSER')) {
        assert.equal(args.at(-1), USER); userPresent = false;
        return ok(state.fail === 'cleanup-user' ? '0' : '1');
      }
      if (args.includes('WHOAMI')) {
        if (options.env.REDISCLI_AUTH === 'wrong-synthetic-password') return state.fail === 'wrong-password-accepted'
          ? ok(USER) : { ...ok('default'), stderr: 'AUTH failed: WRONGPASS invalid username-password pair' };
        return ok(state.fail === 'identity' ? 'default' : USER);
      }
      assert.fail('Unexpected native command');
    }
  };
  const consume = (backupEnv) => { state.backupEnv = backupEnv; return ok('{}'); };
  return { state, injected, consume };
}

test('native fixture requires its exact disposable scope before any command', async () => {
  for (const change of [{ WABP_REHEARSAL_MODE: 'production-archive' }, { COMPOSE_PROJECT_NAME: 'live' },
    { DATABASE_URL: 'postgresql://real/db' }, { REDIS_URL: 'redis://live/0' }]) {
    const f = fixture(); Object.assign(f.state.env, change);
    await assert.rejects(withNativeBackupCredentialFixture(f.consume, f.injected), /disposable scope/u);
    assert.equal(f.state.calls.length, 0);
  }
});

test('full native sequence binds service options, Redis identity, official backup routes and exact cleanup', async () => {
  const f = fixture();
  const { proof } = await withNativeBackupCredentialFixture(f.consume, f.injected);
  assert.equal(proof.result, 'PASS'); assert.equal(proof.postgresServiceFilesRemoved, 3);
  assert.equal(proof.postgresWrongPasswordRefused, true);
  assert.equal(proof.tlsPositiveHandshakeVerified, false); assert.equal(proof.productionCredentialsUsed, false);
  assert.match(f.state.uris[0], /password=wa_bot&sslmode=disable/u);
  assert.match(f.state.uris[0], /application_name=wabp\+native&options=-c%20search_path%3Dpg_catalog/u);
  assert.match(f.state.backupEnv.REDIS_URL, /^redis:\/\/wabp_native_backup:native%40redis%3Afixture@redis/u);
  assert.match(f.state.backupEnv.DATABASE_URL, /schema=public&sslmode=disable/u);
  assert.match(f.state.backupEnv.WA_WHATSMEOW_STORE_DSN, /schema=whatsmeow&sslmode=disable/u);
  assert.equal(f.state.calls.filter((call) => call.args.includes('DELUSER')).length, 1);
  assert.equal(f.state.calls.at(-1).args.includes('GETUSER'), true);
});

test('wrong PostgreSQL values or unrelated TLS failure cannot satisfy native proof', async () => {
  for (const failure of ['postgres-values', 'postgres-password-accepted', 'tls-unrelated']) {
    const f = fixture(); f.state.fail = failure;
    await assert.rejects(withNativeBackupCredentialFixture(f.consume, f.injected), /Native credential fixture failed/u);
    assert.equal(f.state.backupEnv, null);
    assert.equal(f.state.calls.some((call) => call.args.includes('SETUSER')), false);
  }
});

test('existing ACL user is preserved; no create, delete or backup is attempted', async () => {
  const f = fixture(); f.state.fail = 'existing-user';
  await assert.rejects(withNativeBackupCredentialFixture(f.consume, f.injected), /initially absent/u);
  assert.equal(f.state.calls.some((call) => call.args.includes('SETUSER') || call.args.includes('DELUSER')), false);
  assert.equal(f.state.backupEnv, null);
});

test('uncertain creation, wrong authenticated identity and accepted wrong password all clean only the exact user', async () => {
  for (const failure of ['create-user', 'identity', 'wrong-password-accepted']) {
    const f = fixture(); f.state.fail = failure;
    await assert.rejects(withNativeBackupCredentialFixture(f.consume, f.injected), /Native credential fixture failed/u);
    assert.equal(f.state.calls.filter((call) => call.args.includes('DELUSER')).length, 1);
    assert.equal(f.state.backupEnv, null);
  }
});

test('failed or throwing official backup still removes the exact ACL user, never publishes PASS', async () => {
  for (const consume of [() => ({ status: 1 }), () => { throw new Error('synthetic backup failure'); }]) {
    const f = fixture();
    await assert.rejects(withNativeBackupCredentialFixture(consume, f.injected));
    assert.equal(f.state.calls.filter((call) => call.args.includes('DELUSER')).length, 1);
    assert.equal(f.state.calls.at(-1).args.includes('GETUSER'), true);
  }
});

test('ACL cleanup failure and installed helper drift prevent PASS', async () => {
  for (const change of [{ fail: 'cleanup-user' }, { readsDiffer: true }]) {
    const f = fixture(); Object.assign(f.state, change);
    await assert.rejects(withNativeBackupCredentialFixture(f.consume, f.injected), /Native credential fixture failed/u);
  }
});

test('Linux service file mode or retained file refuses native acceptance before Redis mutation', async () => {
  for (const mutation of [(f) => { f.state.privateMode = 0o644; }, (f) => { f.injected.exists = () => true; }]) {
    const f = fixture(); mutation(f);
    await assert.rejects(withNativeBackupCredentialFixture(f.consume, f.injected), /Native credential fixture failed/u);
    assert.equal(f.state.calls.some((call) => call.args.includes('SETUSER')), false);
  }
});

test('actual report command requires complete native fixture proof but leaves production-archive branch unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wabp-native-report-test-'));
  try {
    const f = fixture();
    const { proof } = await withNativeBackupCredentialFixture(f.consume, f.injected);
    const files = ['artifact.json', 'restore.json', 'images.json'].map((name) => join(root, name));
    await writeFile(files[1], '{}', { mode: 0o600 });
    await writeFile(files[2], '{"images":[]}', { mode: 0o600 });
    const report = (name) => spawnSync(process.execPath, [fileURLToPath(new URL('./make-report.mjs', import.meta.url)),
      ...files, join(root, name)], { encoding: 'utf8', timeout: 3000, maxBuffer: 65536,
      env: { ...process.env, ...f.state.env, WABP_REHEARSAL_GIT_COMMIT: 'a'.repeat(40),
        WABP_REHEARSAL_COMPOSE_CONFIG_SHA256: 'b'.repeat(64) } });
    await writeFile(files[0], '{}', { mode: 0o600 });
    assert.notEqual(report('missing.json').status, 0);
    for (const [index, invalid] of [null, { ...proof, redisFixtureUserRemoved: false },
      { ...proof, tlsPositiveHandshakeVerified: true }, { ...proof, clients: {} }].entries()) {
      await writeFile(join(root, 'native-credential-verification.json'), JSON.stringify(invalid), { mode: 0o600 });
      assert.notEqual(report(`invalid-${index}.json`).status, 0);
    }
    await writeFile(join(root, 'native-credential-verification.json'), JSON.stringify(proof), { mode: 0o600 });
    assert.equal(report('valid.json').status, 0);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'valid.json'))).nativeCredentials, proof);
    await rm(join(root, 'native-credential-verification.json'));
    await writeFile(files[0], JSON.stringify({ mode: 'production-archive', suppliedProvenance: { cutoverId: 'fixture' } }), { mode: 0o600 });
    assert.equal(report('production.json').status, 0);
    assert.equal(Object.hasOwn(JSON.parse(await readFile(join(root, 'production.json'))), 'nativeCredentials'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { postgresServiceDefinition, redisAuthentication, withPostgresCredentials } from '../lib/backup-native-credentials.mjs';

test('PostgreSQL service retains decoded hierarchy, SSL, options, query overrides and duplicate precedence', () => {
  const result = postgresServiceDefinition('postgresql://user:p%40ss@localhost:5432/db?schema=public&sslmode=verify-full&sslrootcert=%2Frun%2Fca.pem&sslpassword=key%3Dpass&connect_timeout=7&options=-c%20search_path%3Dpublic&password=first&password=final%3Apass&application_name=a+b', {});
  assert.equal(result, '[wabp_backup]\nuser=user\npassword=final:pass\nhost=localhost\nport=5432\ndbname=db\nsslmode=verify-full\nsslrootcert=/run/ca.pem\nsslpassword=key=pass\nconnect_timeout=7\noptions=-c search_path=public\napplication_name=a+b\n');
});

test('PostgreSQL IPv6, URI-encoded socket query, SSL aliases and query override preserve libpq meaning', () => {
  assert.match(postgresServiceDefinition('postgresql://u:p@[::1]:5432/db?ssl=true', {}), /host=::1\nport=5432\ndbname=db\nsslmode=require\n/u);
  assert.match(postgresServiceDefinition('postgresql:///db?host=%2Frun%2Fpostgresql&requiressl=0', {}), /host=\/run\/postgresql\nsslmode=prefer\n/u);
});

for (const connection of [
  'password=do-not-echo',
  'postgresql://u:secret@one:5432,two:5432/db',
  'postgresql://u:secret@host/db?service=other',
  'postgresql://u:secret%20@host/db',
  'postgresql://u:secret%0Ainjected@host/db',
  'postgresql://u:secret%00@host/db',
  'postgresql://u:secret%GG@host/db',
  'postgresql://u:secret@host/db?sslmode=require&&application_name=backup',
  `postgresql://u:${'x'.repeat(1024)}@host/db`
]) {
  test(`unrepresentable PostgreSQL form ${connection.startsWith('password=') ? 'conninfo' : 'URI'} is refused without input disclosure`, () => {
    assert.throws(() => postgresServiceDefinition(connection, {}), (error) => {
      assert.equal(error.message, 'Unsupported native backup connection; use a supported ordinary URI');
      return true;
    });
  });
}

test('ambient PostgreSQL service cannot be silently shadowed', () => {
  assert.throws(() => postgresServiceDefinition('postgresql://host/db', { PGSERVICE: 'existing' }), /Unsupported native backup connection/u);
});

test('Redis auth preserves username, percent-decoded password, database, TLS and child-only environment', () => {
  const env = { DATABASE_URL: 'not-in-child', REDIS_URL: 'not-in-child', WA_WHATSMEOW_STORE_DSN: 'not-in-child', REDISCLI_AUTH: 'old', PATH: 'retained' };
  const result = redisAuthentication('rediss://acl-user:r%40w%3Apass@host:6380/7', env);
  assert.deepEqual(result.args, ['--user', 'acl-user', '--tls', '-u', 'rediss://host:6380/7']);
  assert.deepEqual(result.env, { REDISCLI_AUTH: 'r@w:pass', PATH: 'retained' });
  assert.equal(env.REDISCLI_AUTH, 'old');
  assert.equal(redisAuthentication('redis://bare-password@host/2', {}).env.REDISCLI_AUTH, 'bare-password');
  assert.deepEqual(redisAuthentication('redis://host/2', { REDISCLI_AUTH: 'ambient' }).env, { REDISCLI_AUTH: 'ambient' });
});

test('unsupported Redis queries and unrepresentable passwords fail closed', () => {
  for (const value of ['redis://:secret@host/2?tls=true', 'not a URL password=secret', 'redis://:secret%00@host', 'redis://:secret%GG@host', 'redis://host/secret@another-host', 'redis://host/2-invalid']) {
    assert.throws(() => redisAuthentication(value, {}), /Unsupported native backup connection/u);
  }
});

test('Redis explicit empty credentials remain present and override ambient authentication', () => {
  for (const [userinfo, userArgs] of [[':', ['--user', '']], ['acl-user:', ['--user', 'acl-user']], ['', []]]) {
    const result = redisAuthentication(`redis://${userinfo}@host/0`, { REDISCLI_AUTH: 'must-not-win' });
    assert.deepEqual(result.args, [...userArgs, '-u', 'redis://host/0']);
    assert.equal(Object.hasOwn(result.env, 'REDISCLI_AUTH'), true);
    assert.equal(result.env.REDISCLI_AUTH, '');
  }
});

test('service files are private, outside backups, absent after success and failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'wabp-native-credentials-test-'));
  const previous = { BACKUP_DIR: process.env.BACKUP_DIR, PGSERVICE: process.env.PGSERVICE };
  process.env.BACKUP_DIR = join(root, 'backups');
  process.env.PGSERVICE = '';
  mkdirSync(process.env.BACKUP_DIR);
  try {
    for (const fail of [false, true]) {
      let service;
      const invoke = () => withPostgresCredentials('postgresql://user:synthetic@host/db', (connection, env) => {
        service = env.PGSERVICEFILE;
        assert.equal(connection, 'service=wabp_backup');
        assert.ok(!service.startsWith(root));
        assert.equal(lstatSync(service).nlink, 1);
        if (process.platform !== 'win32') {
          assert.equal(lstatSync(service).mode & 0o777, 0o600);
          assert.equal(lstatSync(dirname(service)).mode & 0o777, 0o700);
        }
        assert.match(readFileSync(service, 'utf8'), /password=synthetic\n/u);
        if (fail) throw new Error('synthetic child failure');
        return 123;
      });
      if (fail) assert.throws(invoke, /synthetic child failure/u);
      else assert.equal(invoke(), 123);
      assert.equal(existsSync(service), false);
      assert.equal(existsSync(dirname(service)), false);
    }
    process.env.BACKUP_DIR = tmpdir();
    assert.throws(() => withPostgresCredentials('postgresql://host/db', () => assert.fail('must not run')), /outside the backup root/u);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true });
  }
});

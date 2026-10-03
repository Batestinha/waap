import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, copyFile, rm, realpath, stat } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { observeRedisKey } from './redis-production-observation.mjs';
import { validateRedisObservation, sha256 } from './production-archive-contract.mjs';

const binary = process.env.WABP_TEST_REDIS_SERVER;
const repoRequire = createRequire(new URL('../../../package.json', import.meta.url));

test('native isolated Redis RDB restores logical values, full stream PEL state and original expiry deadlines',
  { skip: process.platform !== 'linux' || !binary, timeout: 30_000 }, async () => {
    const Redis = repoRequire('ioredis');
    assert.ok(path.isAbsolute(binary));
    assert.ok((await stat(binary)).isFile());
    const version = spawnSync(binary, ['--version'], { encoding: 'utf8' });
    assert.equal(version.status, 0);
    const root = await mkdtemp('/var/tmp/wabp-redis-test-');
    assert.equal(await realpath(root), root);
    const processes = new Set();
    const clients = new Set();
    let receipt;
    async function start(name) {
      const directory = path.join(root, name);
      await mkdir(directory, { mode: 0o700, recursive: true });
      const socket = path.join(directory, 'redis.sock');
      const child = spawn('prlimit', ['--as=536870912', '--cpu=30', '--nofile=128', '--', binary,
        '--port', '0', '--unixsocket', socket, '--unixsocketperm', '700', '--daemonize', 'no',
        '--dir', directory, '--dbfilename', 'dump.rdb', '--appendonly', 'no', '--save', '',
        '--maxmemory', '64mb', '--maxmemory-policy', 'noeviction', '--maxclients', '8'],
      { stdio: ['ignore', 'ignore', 'ignore'] });
      child.on('error', () => {});
      processes.add(child);
      for (let attempt = 0; attempt < 100; attempt++) {
        assert.equal(child.exitCode, null, 'isolated Redis exited before its Unix socket became ready');
        if (await stat(socket).catch(() => null)) break;
        await delay(25);
      }
      const client = new Redis({ path: socket, lazyConnect: true, retryStrategy: null, enableOfflineQueue: false,
        maxRetriesPerRequest: 0, commandTimeout: 2000 });
      client.on('error', () => {});
      clients.add(client);
      await client.connect();
      assert.equal(await client.ping(), 'PONG');
      return { client, child, directory };
    }
    async function stop(instance) {
      const exited = once(instance.child, 'exit');
      await instance.client.call('SHUTDOWN', 'NOSAVE').catch(() => {});
      await exited;
      instance.client.disconnect();
      clients.delete(instance.client);
      processes.delete(instance.child);
    }
    try {
      const source = await start('source');
      const db = source.client;
      await db.set(Buffer.from([255, 1]), Buffer.from([0, 255, 2]));
      await db.rpush('fixture:list', 'first', 'second');
      await db.sadd('fixture:set', ...Array.from({ length: 600 }, (_, i) => `member-${i}`));
      await db.hset('fixture:hash', ...Array.from({ length: 600 }, (_, i) => [`field-${i}`, `value-${i}`]).flat());
      await db.zadd('fixture:zset', '1.25', 'first', '-2', 'second');
      const stream = 'bull:fixture:events';
      await db.xadd(stream, '1000-0', 'event', 'active', 'jobId', 'job-one');
      await db.xadd(stream, '1001-0', 'event', 'completed', 'jobId', 'job-two');
      await db.xadd(stream, '1002-0', 'event', 'failed', 'jobId', 'job-three');
      await db.xgroup('CREATE', stream, 'fixture-group', '0-0');
      await db.xreadgroup('GROUP', 'fixture-group', 'consumer-a', 'COUNT', 2, 'STREAMS', stream, '>');
      await db.xreadgroup('GROUP', 'fixture-group', 'consumer-b', 'COUNT', 1, 'STREAMS', stream, '>');
      await db.xdel(stream, '1001-0'); // A PEL tombstone remains real delivery state.
      const capturedAt = Date.now();
      await db.set('fixture:expires', 'expired-after-capture', 'PXAT', capturedAt + 1500);
      await db.set('fixture:future', 'keep-original-deadline', 'PXAT', capturedAt + 60_000);
      const keys = await db.keysBuffer('*');
      const expected = [];
      for (const key of keys) {
        const { actual } = await observeRedisKey(db, key);
        assert.ok(actual);
        expected.push({ key, expected: actual, keySha256: sha256(key) });
      }
      await db.save();
      const restoreDirectory = path.join(root, 'restored');
      await mkdir(restoreDirectory, { mode: 0o700 });
      await copyFile(path.join(source.directory, 'dump.rdb'), path.join(restoreDirectory, 'dump.rdb'));
      await stop(source);
      await delay(Math.max(0, capturedAt + 1600 - Date.now()));
      const restored = await start('restored');
      let matched = 0;
      let expired = 0;
      for (const wanted of expected) {
        const { actual, observedAtMs } = await observeRedisKey(restored.client, wanted.key);
        const status = validateRedisObservation(wanted.expected, actual, observedAtMs);
        if (status === 'matched') matched++;
        else expired++;
      }
      assert.equal(expired, 1);
      assert.equal(matched, 7);
      assert.equal(await restored.client.dbsize(), matched);
      const expectedStream = expected.find((item) => item.key.toString() === stream).expected;
      await restored.client.xclaim(stream, 'fixture-group', 'consumer-b', 0, '1000-0', 'RETRYCOUNT', 5);
      const mutated = await observeRedisKey(restored.client, stream);
      assert.throws(() => validateRedisObservation(expectedStream, mutated.actual, mutated.observedAtMs));
      await restored.client.xtrim(stream, 'MAXLEN', 0);
      const truncated = await observeRedisKey(restored.client, stream);
      assert.throws(() => validateRedisObservation(expectedStream, truncated.actual, truncated.observedAtMs));
      await stop(restored);
      receipt = { nativeRedisVersion: version.stdout.trim(), sourceKeyCount: expected.length,
        restoredMatchedKeyCount: matched, expiredSinceCaptureCount: expired, streamGroupsAndPELVerified: true,
        mutationRejected: true, truncationRejected: true, tcpPortsOpened: 0 };
    } finally {
      for (const client of clients) client.disconnect();
      for (const child of processes) if (child.pid && child.exitCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      assert.ok(root.startsWith('/var/tmp/wabp-redis-test-') && path.dirname(root) === '/var/tmp');
      assert.equal(await realpath(root), root);
      await rm(root, { recursive: true, force: true });
    }
    process.stdout.write(`${JSON.stringify({ ...receipt, cleanupVerified: true })}\n`);
  });

/** Offline account with a fake transport and real PostgreSQL, DBOS, supervisor, IPC and plugin sessions. */
import { appendFileSync, readFileSync } from 'node:fs';
import { exitAfterDisconnect } from '../../src/platform/db/exitAfterDisconnect';
import { takeOverStopSignals } from '../../src/runtime/accountRuntime/stopSignals';
import { join } from 'node:path';
import { PluginManager } from '../../src/platform/pluginRuntime/manager/pluginManager';
import { PluginRuntimeLoader } from '../../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { createDurablePluginRemovalCoordinator } from '../../src/platform/pluginRuntime/manager/pluginRemovalState';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { prisma } from '../../src/platform/db/prisma';
import type { AppConfig } from '../../src/platform/config/runtimeConfig';
import { PluginRuntimeConsumerKind } from '@prisma/client';
import { createJobQueue } from '../../src/platform/jobs/queue';
import { startDurableWorker, runJobStep } from '../../src/platform/jobs/durableQueue';
import { pluginDurable, registerPluginDurableFunctions } from '../../src/platform/jobs/pluginRuns';
import { workerInventoryKey } from '../../src/platform/pluginRuntime/runtime/pluginRuntimeRevisionService';
import { deferred, stagingWorker, workerChannel } from '../../src/platform/pluginRuntime/worker/channel';
import { supervise } from '../../src/platform/pluginRuntime/worker/supervisor';
import { workerTransport } from '../../src/platform/transport/pluginWorkerTransport';
import { TransportRateLimitError } from '../../src/platform/transport/transportErrors';
import type { TransportAdapter, TransportEventHandlers } from '../../src/platform/transport/transportTypes';
import { PluginRuntimeActivationSession, createPluginRuntimeActivationRequester } from '../../src/platform/pluginRuntime/runtime/pluginRuntimeActivationSession';

const pluginId = 'vendor.sample';
const root = process.env.TEST_PACKAGE_ROOT!;
const binding = process.env.TEST_WORKER_BINDING ?? randomUUID();
process.env.TEST_WORKER_BINDING = binding;
const config = { RUNTIME_BINDING_ID: binding, APP_PORT: 0, APP_HOST: '127.0.0.1' } as AppConfig;
const consumerKey = 'account-runtime:' + binding;
const queue = createJobQueue(config);
const backendLog = join(root, 'worker-backends');
const logger = { info() {}, warn() {} };

async function child() {
  const channel = workerChannel!;
  const [backend] = await prisma.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
  appendFileSync(backendLog, backend!.pid + '\n');
  const session = await PluginRuntimeActivationSession.begin({
    db: prisma, consumerKey, consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME, runtimeBindingId: binding, logger
  });
  const loaded = await new PluginRuntimeLoader({
    db: prisma, policy: { allowLocalDev: true, allowUnverifiedLoad: false }, failOnLoadError: true
  }).loadPlugins();
  const transport = workerTransport(channel);
  channel.handle('operate', async (value: string) => {
    if (value === 'crash') process.kill(process.pid, 'SIGKILL');
    if (value === 'limit') {
      await assert.rejects(transport.getGroupParticipants('test'), TransportRateLimitError);
    }
    await transport.sendText('test', value + ':' + process.pid);
    return process.pid;
  });
  if (!process.env.TEST_DROP_HANDLER) registerPluginDurableFunctions('sample', {
    run: async run => {
      await assert.rejects(run.step('handled', async () => { throw new Error('handled failure'); }), /handled failure/);
      await run.step('before', async () => { await transport.sendText('test', 'first:' + process.pid); return 'done'; });
      const result = await run.waitFor('go', 30_000);
      await run.step('after', async () => { await transport.sendText('test', String(result) + ':' + process.pid); });
    }
  });
  await transport.start({ onReady: async () => {
    if (stagingWorker) {
      assert.equal(await transport.getCurrentBotWid(), 'offline');
      await assert.rejects(transport.sendText('test', 'premature'), /Inactive worker/);
    }
    await startDurableWorker(queue, async job => {
      await runJobStep(job, async () => { await transport.sendText('test', 'job:' + process.pid); });
    }, { concurrency: 1, pollMs: 200 });
    await session.markActive(loaded.plugins.map(plugin => plugin.manifest), loaded.skipped);
  } });
  session.startMonitor(() => { throw new Error('Legacy shutdown callback invoked'); }, { pollIntervalMs: 100 });
  takeOverStopSignals(() => {
    void session.markDraining().finally(() => exitAfterDisconnect(prisma, 0));
  });
}

async function test() {
  const sent: string[] = [];
  let starts = 0;
  let stops = 0;
  let attached: TransportEventHandlers = {};
  const barrier = deferred();
  let handover = false;
  let hold = false;
  const transport = {
    start: async (handlers: TransportEventHandlers) => { starts++; attached = handlers; await handlers.onReady?.('offline'); },
    stop: async () => { stops++; },
    getCurrentBotWid: async () => {
      if (hold) { handover = true; await barrier.promise; }
      return 'offline';
    },
    sendText: async (_: string, value: string) => { sent.push(value); },
    getGroupParticipants: async () => {
      throw new TransportRateLimitError({ providerId: 'offline', method: 'getGroupParticipants', source: 'provider', outcome: 'rejected' });
    }
  } as unknown as TransportAdapter;
  let count = 0;
  async function until(check: () => boolean | Promise<boolean>) {
    const end = Date.now() + 20_000;
    while (!await check()) {
      if (Date.now() > end) throw new Error('Timed out waiting for ' + check.toString());
      await sleep(50);
    }
  }
  // Each generation records a real PostgreSQL backend. The old binary engines
  // must release it even when the candidate fails or the worker dies by SIGKILL.
  async function checkRetirement() {
    const pids = readFileSync(backendLog, 'utf8').trim().split('\n').map(Number);
    assert.ok(pids.length > 1 && pids.every(Number.isSafeInteger));
    await until(async () => {
      const connected = await prisma.$queryRaw<Array<{ pid: number }>>`SELECT pid FROM pg_stat_activity WHERE datname=current_database()`;
      return pids.slice(0, -1).every(pid => !connected.some(row => row.pid === pid));
    });
  }
  assert.equal(await prisma.pluginInstallation.count({ where: { status: { in: ['INSTALLED', 'REMOVING'] } } }), 0,
    'Refusing to run against an existing installation');
  const reload = createPluginRuntimeActivationRequester({ db: prisma, graceMs: 1 });
  const manager = new PluginManager(prisma, [], { record: async () => undefined }, {
    installDir: join(root, 'packages'), allowSideload: true, allowLocalDev: true,
    coordinatePluginRemoval: createDurablePluginRemovalCoordinator(prisma), requestRuntimeActivation: reload
  });
  const versions = async () => (await prisma.botSetting.findUniqueOrThrow({
    where: { key: workerInventoryKey(consumerKey) }
  })).valueJson as { generation: string; versions: Record<string, string> };
  await supervise({ config, db: prisma, entry: __filename, transport, activate() { count++; },
    message: async (observation, call) => { await call(observation.message.body); } });
  const send = async (body: string) => attached.onMessage!({ message: { body } } as never);
  await until(() => count === 1);
  await manager.installSource('directory', join(root, '1.0.0'));
  await until(() => count === 2);
  assert.deepEqual((await versions()).versions, { [pluginId]: '1.0.0' });
  await send('limit');
  const first = sent[0]!.split(':')[1];
  assert.ok(first);
  await queue.add('plugin.job', {} as never);
  const runs = pluginDurable('sample', binding);
  await runs.start('run', binding, {});
  await until(() => sent.includes('first:' + first) && sent.includes('job:' + first));
  const current = () => prisma.pluginRuntimeActivation.findUniqueOrThrow({ where: { consumerKey } });
  const initial = await current();
  process.env.TEST_DROP_HANDLER = '1';
  await manager.reload();
  await until(async () => Boolean((await current()).lastError));
  const failed = await current();
  assert.match(failed.lastError!, /Waiting for open runs/);
  assert.equal(failed.processInstanceId, initial.processInstanceId);
  assert.equal(failed.loadedRevision, initial.loadedRevision);
  await send('rollback');
  assert.equal(sent.at(-1), 'rollback:' + first);
  delete process.env.TEST_DROP_HANDLER;
  hold = true;
  await manager.installSource('directory', join(root, '1.1.0'));
  await until(() => handover);
  const queued = send('queued');
  await sleep(50);
  assert.ok(!sent.some(value => value.startsWith('queued:')));
  barrier.resolve();
  await queued;
  await until(() => count === 3);
  await send('after');
  const second = sent.at(-1)!.split(':')[1];
  assert.notEqual(first, second);
  assert.deepEqual(sent.filter(value => value.startsWith('queued:')), ['queued:' + second]);
  const active = await current();
  assert.equal(active.lastError, null);
  assert.deepEqual(await versions(), { generation: active.processInstanceId, versions: { [pluginId]: '1.1.0' } });
  assert.ok(await runs.signal('run', binding, 'go', 'continued'));
  await until(() => sent.includes('continued:' + second));
  assert.equal(sent.filter(item => item.startsWith('first:')).length, 1);
  await until(async () => await prisma.pluginRuntimeDrainAck.count({ where: { consumerKey, stoppedAt: { not: null } } }) === 3);
  assert.equal((await manager.verify(pluginId)).kind, 'verified');
  await manager.trust(pluginId, 'VERIFIED');
  await until(() => count === 4);
  assert.equal((await manager.remove(pluginId)).kind, 'removing');
  await until(() => count === 5);
  await until(async () => await prisma.pluginRuntimeDrainAck.count({ where: { consumerKey, stoppedAt: null } }) === 1);
  assert.deepEqual((await versions()).versions, {});
  assert.equal((await manager.remove(pluginId)).kind, 'removed');
  await checkRetirement();
  for (let i = 1; i <= 2; i++) {
    await manager.reload();
    await until(() => count === 5 + i);
    await checkRetirement();
  }
  await assert.rejects(send('crash'));
  await until(() => count === 8);
  await checkRetirement();
  await send('recovered');
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  assert.equal(sent.length, 8);
  console.log('Verified worker replacement, durable resume, job delivery, retirement and crash recovery');
  process.kill(process.pid, 'SIGTERM');
}

if (!root || process.env.DURABLE_TEST !== '1' || !process.env.DATABASE_URL || !process.env.DBOS_SYSTEM_DATABASE_URL) throw new Error('Requires disposable DURABLE_TEST database');
void (workerChannel ? child() : test()).catch(error => { console.error(error); process.exit(1); });

/** Offline account with a fake transport and real PostgreSQL, DBOS, supervisor, IPC and plugin sessions. */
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
import { deferred, workerChannel } from '../../src/platform/pluginRuntime/worker/channel';
import { supervise } from '../../src/platform/pluginRuntime/worker/supervisor';
import { workerTransport } from '../../src/platform/transport/pluginWorkerTransport';
import { TransportRateLimitError } from '../../src/platform/transport/transportErrors';
import type { TransportAdapter, TransportEventHandlers } from '../../src/platform/transport/transportTypes';
import { PluginRuntimeActivationSession, createPluginRuntimeActivationRequester } from '../../src/platform/pluginRuntime/runtime/pluginRuntimeActivationSession';

const binding = process.env.TEST_WORKER_BINDING ?? randomUUID();
process.env.TEST_WORKER_BINDING = binding;
const config = { RUNTIME_BINDING_ID: binding, APP_PORT: 0, APP_HOST: '127.0.0.1' } as AppConfig;
const consumerKey = 'account-runtime:' + binding;
const queue = createJobQueue(config);
const logger = { info() {}, warn() {} };

async function child() {
  const channel = workerChannel!;
  const session = await PluginRuntimeActivationSession.begin({
    db: prisma, consumerKey, consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME, runtimeBindingId: binding, logger
  });
  const transport = workerTransport(channel);
  channel.handle('operate', async (value: string) => {
    if (value === 'crash') process.exit(7);
    if (value === 'limit') {
      await assert.rejects(transport.getGroupParticipants('test'), TransportRateLimitError);
    }
    await transport.sendText('test', value + ':' + process.pid);
    return process.pid;
  });
  if (!process.env.TEST_DROP_HANDLER) registerPluginDurableFunctions('sample', {
    run: async run => {
      await run.step('before', async () => { await transport.sendText('test', 'first:' + process.pid); return 'done'; });
      const result = await run.waitFor('go', 30_000);
      await run.step('after', async () => { await transport.sendText('test', String(result) + ':' + process.pid); });
    }
  });
  await transport.start({ onReady: async () => {
    await startDurableWorker(queue, async job => {
      await runJobStep(job, async () => { await transport.sendText('test', 'job:' + process.pid); });
    }, { concurrency: 1, pollMs: 200 });
    await session.markActive([{ pluginId: 'sample', version: process.env.TEST_PLUGIN_VERSION || '1.0.0' } as never]);
  } });
  session.startMonitor(() => { throw new Error('Legacy shutdown callback invoked'); }, { pollIntervalMs: 100 });
  process.once('SIGTERM', () => { void session.markDraining().then(() => process.exit()); });
}

async function test() {
  const sent: string[] = [];
  let starts = 0;
  let stops = 0;
  let attached: TransportEventHandlers = {};
  const barrier = deferred();
  let handover = false;
  const transport = {
    start: async (handlers: TransportEventHandlers) => { starts++; attached = handlers; await handlers.onReady?.('offline'); },
    stop: async () => { stops++; },
    getCurrentBotWid: async () => {
      if (process.env.TEST_PLUGIN_VERSION) { handover = true; await barrier.promise; }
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
  await supervise({ config, db: prisma, entry: __filename, transport, activate() { count++; },
    message: async (observation, call) => { await call(observation.message.body); } });
  const send = async (body: string) => attached.onMessage!({ message: { body } } as never);
  await until(() => count === 1);
  await send('limit');
  const first = sent[0]!.split(':')[1];
  assert.ok(first);
  await queue.add('plugin.job', {} as never);
  const runs = pluginDurable('sample', binding);
  await runs.start('run', binding, {});
  await until(() => sent.includes('first:' + first) && sent.includes('job:' + first));
  const reload = createPluginRuntimeActivationRequester({ db: prisma, graceMs: 1 });
  const current = () => prisma.pluginRuntimeActivation.findUniqueOrThrow({ where: { consumerKey } });
  const initial = await current();
  process.env.TEST_DROP_HANDLER = '1';
  await reload({ reason: 'plugin.reload', pluginIds: [], force: true });
  await until(async () => Boolean((await current()).lastError));
  const failed = await current();
  assert.match(failed.lastError!, /Waiting for open runs/);
  assert.equal(failed.processInstanceId, initial.processInstanceId);
  assert.equal(failed.loadedRevision, initial.loadedRevision);
  await send('rollback');
  assert.equal(sent.at(-1), 'rollback:' + first);
  delete process.env.TEST_DROP_HANDLER;
  process.env.TEST_PLUGIN_VERSION = '1.1.0';
  await reload({ reason: 'plugin.reload', pluginIds: [], force: true });
  await until(() => handover);
  const queued = send('queued');
  await sleep(50);
  assert.ok(!sent.some(value => value.startsWith('queued:')));
  barrier.resolve();
  await queued;
  await until(() => count === 2);
  await send('after');
  const second = sent.at(-1)!.split(':')[1];
  assert.notEqual(first, second);
  assert.deepEqual(sent.filter(value => value.startsWith('queued:')), ['queued:' + second]);
  const active = await current();
  assert.equal(active.lastError, null);
  const inventory = await prisma.botSetting.findUniqueOrThrow({ where: { key: workerInventoryKey(consumerKey) } });
  assert.deepEqual(inventory.valueJson, { generation: active.processInstanceId, versions: { sample: '1.1.0' } });
  assert.ok(await runs.signal('run', binding, 'go', 'continued'));
  await until(() => sent.includes('continued:' + second));
  assert.equal(sent.filter(item => item.startsWith('first:')).length, 1);
  await until(async () => await prisma.pluginRuntimeDrainAck.count({ where: { consumerKey, stoppedAt: { not: null } } }) === 2);
  await assert.rejects(send('crash'));
  await until(() => count === 3);
  await send('recovered');
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  assert.equal(sent.length, 8);
  console.log('Verified worker replacement, durable resume, job delivery, retirement and crash recovery');
  process.kill(process.pid, 'SIGTERM');
}

if (process.env.DURABLE_TEST !== '1' || !process.env.DATABASE_URL) throw new Error('Requires disposable DURABLE_TEST database');
void (workerChannel ? child() : test()).catch(error => { console.error(error); process.exit(1); });

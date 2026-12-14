import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchDurableJobs, shutdownDurableJobs } from '../src/platform/jobs/durableQueue';
import {
  pluginDurable, pluginRunQueueName, registerPluginDurableFunctions, startPluginRuns
} from '../src/platform/jobs/pluginRuns';
import type { DurableJson, DurableRun } from '../packages/plugin-sdk/src/durable';

/**
 * Plugins' durable functions on a real Postgres. Runs only with DURABLE_TEST=1 and a DATABASE_URL of a throwaway
 * server (tests/durableQueue.integration.test.ts has the same setup). DURABLE_TEST_PHASE=plugin-crash|plugin-recover
 * runs the recovery check in two processes: the first exits inside a run's second step, the second finishes the run
 * without running its first step again.
 */
const enabled = process.env.DURABLE_TEST === '1';
const phase = process.env.DURABLE_TEST_PHASE;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(100);
  }
}

describe.runIf(enabled && phase === undefined)('plugin durable functions', () => {
  const events: string[] = [];
  const durable = pluginDurable('test.events', 'test-bot');
  const other = pluginDurable('test.other', 'test-bot');

  beforeAll(async () => {
    await launchDurableJobs({ executorId: 'test-plugins', queues: [pluginRunQueueName('test-bot')] });
    await startPluginRuns('test-bot');
    registerPluginDurableFunctions('test.events', {
      deliver: async (run: DurableRun, input: { text: string }) => {
        const sent = await run.step('send', async () => { events.push(`send:${run.key}:${input.text}:${run.idempotencyKey('send')}`); return 'm1'; });
        await run.step('record', async () => { events.push(`record:${run.key}:${sent}`); });
      },
      lifecycle: async (run: DurableRun, input: { closeAfterMs: number }) => {
        const vote = await run.waitFor<{ choice: string }>('vote', input.closeAfterMs);
        await run.step('close', async () => { events.push(`close:${run.key}:${vote?.choice ?? 'none'}`); });
      },
      sleeper: async (run: DurableRun) => {
        const started = await run.now();
        await run.sleep(1_200);
        await run.step('woke', async () => { events.push(`woke:${run.key}:${Date.now() - started >= 1_100}`); });
      },
      flaky: async (run: DurableRun) => {
        let attempts = 0;
        await run.step('try', async () => {
          attempts += 1;
          if (attempts < 3) throw new Error('planned failure');
          events.push(`flaky:${run.key}:${attempts}`);
        }, { attempts: 3, intervalSeconds: 0.1, backoff: 1 });
      },
      broken: async (run: DurableRun) => {
        await run.step('fail', async () => { throw new Error('always broken'); });
      },
      answer: async (run: DurableRun, input: { text: string }) => {
        const id = await run.step('send', async () => { events.push(`answer:${run.key}`); return `id-${input.text}`; });
        return { messageId: id };
      },
      slow: async (run: DurableRun) => {
        await run.step('wait', async () => { await wait(2_000); events.push(`slow:${run.key}`); });
        return 'late';
      },
      outer: async (run: DurableRun) => {
        // A step that calls another function: as plugin code inside a job's step does.
        return run.step('call', async () => {
          const inner = await durable.call('answer', `inner-${run.key}`, { text: 'nested' });
          return inner.status === 'completed' ? inner.result ?? null : 'running';
        });
      },
      held: async (run: DurableRun) => {
        await run.step('hold', async () => { events.push(`held:${run.key}`); await wait(1_500); });
      },
      owner: async (run: DurableRun) => {
        // A claim names its run as owner: open while it runs, not once it ended.
        const whileRunning = await run.step('look', async () => durable.runOpen(run.id));
        return { id: run.id, whileRunning };
      }
    } as never);
  }, 60_000);
  afterAll(async () => { await shutdownDurableJobs(); });

  it('runs a function once per start, each step once, with a stable idempotency key', async () => {
    expect(await durable.start('deliver', 'event-1', { text: 'hi' })).toBe('started');
    await until(() => events.some((entry) => entry.startsWith('record:event-1')));
    expect(events.filter((entry) => entry.startsWith('send:event-1'))).toHaveLength(1);
    expect(events.find((entry) => entry.startsWith('send:event-1'))).toMatch(/^send:event-1:hi:p:test\.events:deliver:event-1:[a-z0-9]+\/send$/);
    await until(async () => (await durable.status('deliver', 'event-1'))?.state === 'succeeded');
  });

  it('does not start a key again while its run is open, and starts it again once it finished', async () => {
    expect(await durable.start('held', 'h-1', {})).toBe('started');
    expect(await durable.start('held', 'h-1', {})).toBe('running');
    await until(async () => (await durable.status('held', 'h-1'))?.state === 'succeeded');
    expect(await durable.start('held', 'h-1', {})).toBe('started');
    await until(() => events.filter((entry) => entry === 'held:h-1').length === 2);
  });

  it('keeps keys with colons apart from their prefixes', async () => {
    await durable.start('deliver', 'a', { text: 'x' });
    await durable.start('deliver', 'a:b', { text: 'y' });
    await until(() => events.some((entry) => entry.startsWith('record:a:b')) && events.some((entry) => entry === 'record:a:m1'));
    expect((await durable.status('deliver', 'a'))?.key).toBe('a');
    expect((await durable.status('deliver', 'a:b'))?.key).toBe('a:b');
  });

  it('delivers a signal to a waiting run, and times out without one', async () => {
    await durable.start('lifecycle', 'poll-1', { closeAfterMs: 20_000 });
    await until(async () => (await durable.status('lifecycle', 'poll-1'))?.state === 'running');
    expect(await durable.signal('lifecycle', 'poll-1', 'vote', { choice: 'yes' })).toBe(true);
    await until(() => events.includes('close:poll-1:yes'));
    await durable.start('lifecycle', 'poll-2', { closeAfterMs: 800 });
    await until(() => events.includes('close:poll-2:none'));
    expect(await durable.signal('lifecycle', 'nobody', 'vote', { choice: 'no' })).toBe(false);
  });

  it('sleeps durably and starts at a given time', async () => {
    await durable.start('sleeper', 's-1', {});
    await until(() => events.some((entry) => entry.startsWith('woke:s-1')));
    expect(events).toContain('woke:s-1:true');
    const at = Date.now() + 1_500;
    await durable.start('deliver', 'later', { text: 'late' }, { at: new Date(at) });
    expect((await durable.status('deliver', 'later'))?.state).toBe('pending');
    await until(() => events.some((entry) => entry.startsWith('record:later')));
  }, 30_000);

  it('retries a step as asked, and reports a run that failed', async () => {
    await durable.start('flaky', 'f-1', {});
    await until(() => events.includes('flaky:f-1:3'));
    await durable.start('broken', 'b-1', {});
    await until(async () => (await durable.status('broken', 'b-1'))?.state === 'failed');
    expect((await durable.status('broken', 'b-1'))?.error).toMatch(/always broken/);
    expect((await durable.list({ state: 'failed' })).map((row) => row.key)).toContain('b-1');
  }, 30_000);

  it('cancels an open run, and keeps each plugin to its own runs', async () => {
    await durable.start('lifecycle', 'poll-3', { closeAfterMs: 60_000 });
    await until(async () => (await durable.status('lifecycle', 'poll-3'))?.state === 'running');
    expect(await durable.cancel('lifecycle', 'poll-3')).toBe(true);
    await until(async () => (await durable.status('lifecycle', 'poll-3'))?.state === 'cancelled');
    expect(await other.status('lifecycle', 'poll-3')).toBeUndefined();
    expect(await other.list()).toEqual([]);
  });

  it('calls a function and waits for its result, also from inside a step', async () => {
    expect(await durable.call('answer', 'c-1', { text: 'x' })).toEqual({ status: 'completed', result: { messageId: 'id-x' } });
    expect((await durable.status('answer', 'c-1'))?.state).toBe('succeeded');
    expect(await durable.call('outer', 'o-1', {})).toEqual({ status: 'completed', result: { messageId: 'id-nested' } });
    await expect(durable.call('broken', 'cb-1', {})).rejects.toThrow(/always broken/);
  }, 30_000);

  it('reports a call still running past its wait, and a call while a run of the key is open', async () => {
    expect(await durable.call('slow', 's-2', {}, { timeoutMs: 300 })).toEqual({ status: 'running' });
    expect(await durable.call('slow', 's-2', {})).toEqual({ status: 'running' });
    await until(async () => (await durable.status('slow', 's-2'))?.state === 'succeeded');
    expect(events.filter((entry) => entry === 'slow:s-2')).toHaveLength(1);
  }, 30_000);

  it('tells whether a run named as owner is still open', async () => {
    const outcome = await durable.call<{ id: string; whileRunning: boolean }>('owner', 'o-1', {});
    expect(outcome.status).toBe('completed');
    const result = outcome.status === 'completed' ? outcome.result! : undefined;
    expect(result?.whileRunning).toBe(true);
    expect(result?.id.startsWith('p:')).toBe(true);
    expect(await durable.runOpen(result!.id)).toBe(false);
    expect(await durable.runOpen('no-such-run')).toBe(false);
  }, 30_000);

  it('refuses names and keys it can not keep apart', async () => {
    await expect(durable.start('Bad Name', 'k', {})).rejects.toThrow(/not valid/);
    await expect(durable.start('deliver', '', {})).rejects.toThrow(/1 to 200/);
    expect(() => registerPluginDurableFunctions('test.events', { 'no-dash': async () => {} } as never)).toThrow(/not valid/);
  });
});

const LOG = '/tmp/plugin-recovery.log';
describe.runIf(enabled && phase === 'plugin-crash')('plugin run recovery, first process', () => {
  it('exits inside the second step', async () => {
    writeFileSync(LOG, '');
    await launchDurableJobs({ executorId: 'test-plugin-recovery', queues: [pluginRunQueueName('recovery-bot')] });
    await startPluginRuns('recovery-bot');
    registerPluginDurableFunctions('test.recovery', {
      deliver: async (run: DurableRun, input: DurableJson) => {
        await run.step('first', async () => { appendFileSync(LOG, `first:${JSON.stringify(input)}\n`); });
        await run.step('second', async () => { appendFileSync(LOG, 'second-started\n'); process.kill(process.pid, 'SIGKILL'); });
      }
    } as never);
    await pluginDurable('test.recovery', 'recovery-bot').start('deliver', 'r-1', { n: 1 });
    await wait(60_000);
  }, 70_000);
});

describe.runIf(enabled && phase === 'plugin-recover')('plugin run recovery, second process', () => {
  it('finishes the run without running its finished step again', async () => {
    expect(existsSync(LOG)).toBe(true);
    await launchDurableJobs({ executorId: 'test-plugin-recovery', queues: [pluginRunQueueName('recovery-bot')] });
    await startPluginRuns('recovery-bot');
    // Registered after launch, as plugins load: the recovered run waits for it.
    await wait(1_000);
    registerPluginDurableFunctions('test.recovery', {
      deliver: async (run: DurableRun) => {
        await run.step('first', async () => { appendFileSync(LOG, 'first-again\n'); });
        await run.step('second', async () => { appendFileSync(LOG, `second-done:${run.recovery}\n`); });
      }
    } as never);
    const durable = pluginDurable('test.recovery', 'recovery-bot');
    await until(async () => (await durable.status('deliver', 'r-1'))?.state === 'succeeded', 60_000);
    const log = readFileSync(LOG, 'utf8');
    expect(log).toContain('first:{"n":1}');
    expect(log).not.toContain('first-again');
    expect(log).toMatch(/second-done:\d/);
    await shutdownDurableJobs();
  }, 90_000);
});

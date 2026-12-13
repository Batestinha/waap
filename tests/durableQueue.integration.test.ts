import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deferJob, DurableJobQueue, durableClient, launchDurableJobs, runJobStep, shutdownDurableJobs, startDurableWorker, type QueuedJob
} from '../src/platform/jobs/durableQueue';
import { drainBullQueues } from '../src/platform/jobs/bullDrain';

/**
 * The job queues on a real Postgres (and Redis for the BullMQ drain). Runs only with DURABLE_TEST=1 and a
 * DATABASE_URL / REDIS_URL of throwaway servers. DURABLE_TEST_PHASE=crash|recover runs the recovery check
 * in two processes: the first exits inside a running job, the second (same executor) finishes it once.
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

describe.runIf(enabled && phase === undefined)('durable job queues', () => {
  const queue = new DurableJobQueue('test.a', 10);
  const other = new DurableJobQueue('test.b');
  const runs: Array<{ name: string; id: string; data: unknown; at: number; deferrals?: number | undefined }> = [];
  const failuresLeft = new Map<string, number>();
  let interactiveBusy = 0;
  let maintenanceSawBusy = false;

  beforeAll(async () => {
    await launchDurableJobs({ executorId: 'test-a', queues: [...queue.queueNames, other.name] });
    const handler = async (job: QueuedJob) => {
      if (job.name === 'defer-me' && !job.opts.deferrals) {
        await deferJob(queue, job, Date.now() + 1_000);
        return;
      }
      await runJobStep(job, async () => {
        const left = failuresLeft.get(job.name) ?? 0;
        if (left > 0) { failuresLeft.set(job.name, left - 1); throw new Error('planned failure'); }
        if (job.name === 'slow-interactive') { interactiveBusy += 1; await wait(1_500); interactiveBusy -= 1; }
        if (job.name === 'maintenance') maintenanceSawBusy ||= interactiveBusy > 0;
        runs.push({ name: job.name, id: job.id, data: job.data, at: Date.now(), deferrals: job.opts.deferrals });
      });
    };
    await startDurableWorker(queue, handler, { concurrency: 2, pollMs: 200, maintenance: { pollMs: 200 } });
    await startDurableWorker(other, handler, { concurrency: 1, pollMs: 200 });
  }, 60_000);
  afterAll(async () => { await shutdownDurableJobs(); });

  it('runs an added job once and reports it completed', async () => {
    const job = await queue.add('plain', { n: 1 });
    await until(() => runs.some((run) => run.id === job.id));
    await until(async () => (await queue.getJob(job.id))?.getState().then((state) => state === 'completed') ?? false);
    expect(runs.filter((run) => run.id === job.id)).toHaveLength(1);
  });

  it('waits out a delay', async () => {
    const added = Date.now();
    const job = await queue.add('delayed', {}, { delay: 1_500 });
    expect(await job.getState()).toBe('delayed');
    expect((await queue.getJobs(['delayed'])).map((row) => row.id)).toContain(job.id);
    await until(() => runs.some((run) => run.id === job.id));
    expect(runs.find((run) => run.id === job.id)!.at - added).toBeGreaterThanOrEqual(1_400);
  });

  it('keeps a kept job id taken after the job ran', async () => {
    const first = await queue.add('kept', {}, { jobId: 'k1' });
    const second = await queue.add('kept', {}, { jobId: 'k1' });
    expect(second.id).toBe(first.id);
    await until(() => runs.some((run) => run.id === first.id));
    await queue.add('kept', {}, { jobId: 'k1' });
    await wait(1_000);
    expect(runs.filter((run) => run.name === 'kept')).toHaveLength(1);
    expect((await queue.getJob('k1'))?.id).toBe(first.id);
  });

  it('deduplicates a removed-on-complete id only while the job waits', async () => {
    const first = await queue.add('dedupe', {}, { jobId: 'd1', removeOnComplete: true, delay: 800 });
    const second = await queue.add('dedupe', {}, { jobId: 'd1', removeOnComplete: true, delay: 800 });
    expect(second.id).toBe(first.id);
    await until(() => runs.filter((run) => run.name === 'dedupe').length === 1);
    await queue.add('dedupe', {}, { jobId: 'd1', removeOnComplete: true });
    await until(() => runs.filter((run) => run.name === 'dedupe').length === 2);
  });

  it('retries a failing step with backoff', async () => {
    failuresLeft.set('flaky', 1);
    const job = await queue.add('flaky', {}, { attempts: 3 });
    await until(() => runs.some((run) => run.id === job.id), 30_000);
    expect(failuresLeft.get('flaky')).toBe(0);
  }, 40_000);

  it('fails a job when its attempts are used up', async () => {
    failuresLeft.set('broken', 5);
    const job = await queue.add('broken', {}, { attempts: 1 });
    await until(async () => (await job.getState()) === 'failed');
  });

  it('adds a deferred job again, without holding a slot', async () => {
    const job = await queue.add('defer-me', { keep: 'payload' });
    await until(() => runs.some((run) => run.name === 'defer-me'));
    const run = runs.find((row) => row.name === 'defer-me')!;
    expect(run.deferrals).toBe(1);
    expect(run.data).toEqual({ keep: 'payload' });
    expect(run.id).toBe(`${job.id}~d1`);
  });

  it('runs maintenance work only while no interactive work runs', async () => {
    await queue.add('slow-interactive', {});
    await wait(400);
    await queue.add('maintenance', {}, { priority: 10 });
    await until(() => runs.some((run) => run.name === 'maintenance'));
    expect(maintenanceSawBusy).toBe(false);
  });

  it('counts, lists and removes jobs', async () => {
    const job = await queue.add('later', {}, { delay: 60_000, jobId: 'later-1' });
    expect((await queue.getJobCounts('delayed', 'completed')).delayed).toBeGreaterThanOrEqual(1);
    expect(await queue.remove('later-1')).toBe(1);
    expect(await queue.getJob(job.id)).toBeUndefined();
  });

  it('moves BullMQ jobs to the durable queues once', async () => {
    const redis = new Redis(process.env.REDIS_URL!);
    const base = 'bull:test.b';
    const now = Date.now();
    await redis.hset(`${base}:meta`, 'version', 'bullmq:5');
    await redis.hset(`${base}:plugin%3Aremind%3A1`, { name: 'bull-delayed', data: JSON.stringify({ from: 'bull' }), opts: JSON.stringify({ attempts: 3 }), timestamp: String(now), delay: '1000' });
    await redis.zadd(`${base}:delayed`, String((now + 1_000) * 0x1000), 'plugin%3Aremind%3A1');
    await redis.hset(`${base}:77`, { name: 'bull-waiting', data: JSON.stringify({ from: 'bull' }), opts: '{}', timestamp: String(now), delay: '0' });
    await redis.lpush(`${base}:wait`, '77');
    await redis.zadd(`${base}:delayed`, String(now * 0x1000), 'repeat:abc:1');
    expect(await drainBullQueues(process.env.REDIS_URL!, [other])).toEqual({ moved: 2, dropped: 1 });
    expect(await drainBullQueues(process.env.REDIS_URL!, [other])).toEqual({ moved: 0, dropped: 0 });
    expect(await redis.zcard(`${base}:delayed`)).toBe(0);
    expect(await redis.llen(`${base}:wait`)).toBe(0);
    expect((await other.getJob('plugin:remind:1'))?.name).toBe('bull-delayed');
    await until(() => runs.filter((run) => run.name.startsWith('bull-')).length === 2);
    redis.disconnect();
  });

  it('keeps step rows small: the client sees the jobs of this application only', async () => {
    const client = await durableClient();
    const rows = await client.listWorkflows({ queueName: queue.queueNames, limit: 500 });
    expect(rows.every((row) => row.applicationVersion === 'wabp-jobs-1')).toBe(true);
  });
});

describe.runIf(enabled && phase !== undefined)('recovery of a running job', () => {
  const marker = '/tmp/durable-recovery.log';
  const queue = new DurableJobQueue('test.recovery');
  it(`phase ${phase}`, async () => {
    if (phase === 'crash' && existsSync(marker)) writeFileSync(marker, '');
    await launchDurableJobs({ executorId: 'test-recovery', queues: [queue.name] });
    await startDurableWorker(queue, async (job) => {
      await runJobStep(job, async () => {
        appendFileSync(marker, `start ${process.pid}\n`);
        if (phase === 'crash') { await wait(300); process.kill(process.pid, 'SIGKILL'); await wait(10_000); }
        appendFileSync(marker, `done ${process.pid}\n`);
      });
    }, { concurrency: 1, pollMs: 200 });
    if (phase === 'crash') {
      await queue.add('crashy', {});
      await wait(30_000);
      throw new Error('the process should have exited');
    }
    await until(() => existsSync(marker) && readFileSync(marker, 'utf8').includes('done'), 30_000);
    const lines = readFileSync(marker, 'utf8').trim().split('\n');
    expect(lines.filter((line) => line.startsWith('start'))).toHaveLength(2);
    expect(lines.filter((line) => line.startsWith('done'))).toHaveLength(1);
    await shutdownDurableJobs();
  }, 60_000);
});

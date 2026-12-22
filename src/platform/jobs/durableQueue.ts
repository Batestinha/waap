import { workerChannel } from '../pluginRuntime/worker/channel';
import { randomUUID } from 'node:crypto';
import { DBOS, DBOSClient, type WorkflowStatus } from '@dbos-inc/dbos-sdk';
import { prisma } from '../db/prisma';
import { logger } from '../logging/logger';

/**
 * 12-13: DBOS Transact under WABP's job queues (it replaced BullMQ on Redis). One Postgres-backed system for queued,
 * delayed and retried work, recovered by the process that owned it. The queue keeps the shape of the BullMQ queue it
 * replaced (add, getJob, getJobs, getJobCounts, remove), so callers did not change.
 *
 * - Every job is one workflow, `wabp.job`, on the queue it was added to; its run is one step with BullMQ's retries.
 * - A job id given by the caller is either a deduplication id (the queue removed such jobs once done, so the same id
 *   may run again) or the workflow id itself (the queue kept them, so adding it again returns the kept job).
 * - A bot's queue holds interactive work; maintenance work goes to `<queue>.maintenance`, which runs one job at a time
 *   and only while no interactive work runs.
 */
export const DURABLE_APP_NAME = 'wabp';
/** Raise only for an incompatible change of `wabp.job`: work queued under another version is not run. */
export const DURABLE_APP_VERSION = 'wabp-jobs-1';
const JOB_WORKFLOW = 'wabp.job';
const MAINTENANCE_SUFFIX = '.maintenance';
/** Finished jobs are kept this long (BullMQ kept the last 100 completed and 500 failed of each queue). */
const RETENTION_MS = 7 * 24 * 3600_000;

export type JobState = 'waiting' | 'prioritized' | 'paused' | 'delayed' | 'active' | 'completed' | 'failed' | 'unknown';

export interface JobAddOptions {
  jobId?: string | undefined;
  delay?: number | undefined;
  priority?: number | undefined;
  attempts?: number | undefined;
  /** Accepted for BullMQ compatibility; retries back off exponentially from 5 s. */
  backoff?: unknown;
  /** `true` or up to 10: the id is only a deduplication id. Otherwise the id stays taken while the job is kept. */
  removeOnComplete?: boolean | number | undefined;
  removeOnFail?: boolean | number | undefined;
  /** Not supported: periodic work uses a timer that adds a job. */
  repeat?: unknown;
}

export interface StoredJobOptions {
  jobId?: string | undefined;
  delay?: number | undefined;
  priority?: number | undefined;
  attempts?: number | undefined;
  /** How many times a rate limit or the pace deferred this job (each deferral is a new workflow). */
  deferrals?: number | undefined;
}

interface StoredJob<D = unknown> {
  name: string;
  data: D;
  opts: StoredJobOptions;
  /** When the job was first added. */
  timestamp: number;
  delay: number;
}

export interface QueuedJob<D = any, N extends string = string> {
  id: string;
  name: N;
  data: D;
  opts: StoredJobOptions;
  timestamp: number;
  delay: number;
  queueName: string;
  attemptsMade: number;
  processedOn?: number | undefined;
  getState(): Promise<JobState>;
  remove(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// System database and client

export function durableSystemDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DBOS_SYSTEM_DATABASE_URL) return env.DBOS_SYSTEM_DATABASE_URL;
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required for the job queues.');
  const url = new URL(env.DATABASE_URL);
  url.pathname = `/${decodeURIComponent(url.pathname.slice(1)) || 'wa_bot'}_dbos`;
  url.search = '';
  return url.toString();
}

let schemaReady: Promise<void> | undefined;
/** Creates or migrates the system database once per process, one process at a time (DBOS migrations race). */
export function ensureDurableSchema(): Promise<void> {
  if (workerChannel) return Promise.resolve(); // the supervisor has launched DBOS before forking
  schemaReady ??= prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('wabp.dbos.migrate'))`);
    await DBOS.migrate(durableSystemDatabaseUrl());
  }, { timeout: 180_000, maxWait: 60_000 }).catch((error: unknown) => { schemaReady = undefined; throw error; });
  return schemaReady;
}

let clientPromise: Promise<DBOSClient> | undefined;
export function durableClient(): Promise<DBOSClient> {
  clientPromise ??= (async () => {
    await ensureDurableSchema();
    return DBOSClient.create({
      systemDatabaseUrl: durableSystemDatabaseUrl(), applicationName: DURABLE_APP_NAME, systemDatabasePoolSize: 3
    });
  })().catch((error: unknown) => { clientPromise = undefined; throw error; });
  return clientPromise;
}

export async function closeDurableClient(): Promise<void> {
  const pending = clientPromise;
  clientPromise = undefined;
  if (pending) await (await pending.catch(() => undefined))?.destroy();
}

// ---------------------------------------------------------------------------------------------------------------
// The queue

const ACTIVE_STATUSES = new Set(['PENDING']);
const statusToState = (status: string | undefined): JobState => {
  switch (status) {
    case 'ENQUEUED': return 'waiting';
    case 'DELAYED': return 'delayed';
    case 'PENDING': case 'SUSPENDED': return 'active';
    case 'SUCCESS': return 'completed';
    case 'ERROR': case 'CANCELLED': case 'MAX_RECOVERY_ATTEMPTS_EXCEEDED': return 'failed';
    default: return 'unknown';
  }
};
const stateToStatuses = (state: string): string[] => {
  switch (state) {
    case 'waiting': case 'prioritized': case 'wait': return ['ENQUEUED'];
    case 'paused': return [];
    case 'delayed': return ['DELAYED'];
    case 'active': return ['PENDING', 'SUSPENDED'];
    case 'completed': return ['SUCCESS'];
    case 'failed': return ['ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'];
    default: return [];
  }
};

const keepsId = (opts: JobAddOptions) => !(opts.removeOnComplete === true
  || (typeof opts.removeOnComplete === 'number' && opts.removeOnComplete <= 10));

export class DurableJobQueue<D = any, N extends string = string> {
  constructor(
    readonly name: string,
    /** Jobs added with this priority go to `<name>.maintenance` (the bot queue's maintenance lane). */
    private readonly maintenancePriority?: number | undefined
  ) {}

  get queueNames(): string[] {
    return this.maintenancePriority === undefined ? [this.name] : [this.name, this.name + MAINTENANCE_SUFFIX];
  }

  /** The workflow id of a job whose id the queue keeps. */
  keptId(jobId: string): string {
    return `${this.name}|${jobId}`;
  }

  async add(name: N, data: D, opts: JobAddOptions = {}): Promise<QueuedJob<D, N>> {
    const client = await durableClient();
    const queueName = this.maintenancePriority !== undefined && opts.priority === this.maintenancePriority
      ? this.name + MAINTENANCE_SUFFIX : this.name;
    const kept = opts.jobId !== undefined && keepsId(opts);
    const workflowID = opts.jobId === undefined ? `${this.name}|${randomUUID()}`
      : kept ? this.keptId(opts.jobId) : `${this.name}|${opts.jobId}|${randomUUID()}`;
    const delay = Math.max(0, Math.round(opts.delay ?? 0));
    const stored: StoredJob<D> = {
      name, data, timestamp: Date.now(), delay,
      opts: {
        ...(opts.jobId !== undefined ? { jobId: opts.jobId } : {}),
        ...(delay ? { delay } : {}),
        ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
        attempts: opts.attempts ?? 1,
        ...((opts as StoredJobOptions).deferrals ? { deferrals: (opts as StoredJobOptions).deferrals } : {})
      }
    };
    const handle = await client.enqueue({
      queueName, workflowName: JOB_WORKFLOW, workflowID, appVersion: DURABLE_APP_VERSION, applicationName: DURABLE_APP_NAME,
      ...(opts.jobId !== undefined && !kept ? { deduplicationID: `${this.name}|${opts.jobId}`, duplicationPolicy: 'return-existing' as const } : {}),
      ...(delay > 0 ? { delaySeconds: delay / 1000 } : {})
    }, queueName, stored);
    if (handle.workflowID === workflowID && !kept) return this.view(workflowID, queueName, stored);
    return (await this.getJob(handle.workflowID)) ?? this.view(handle.workflowID, queueName, stored);
  }

  async getJob(id: string): Promise<QueuedJob<D, N> | undefined> {
    const client = await durableClient();
    for (const workflowID of id.includes('|') ? [id] : [this.keptId(id), id]) {
      const status = await client.getWorkflow(workflowID);
      if (status && this.queueNames.includes(status.queueName ?? '')) return this.fromStatus(status);
    }
    return undefined;
  }

  async getJobs(states: readonly string[] | string = ['waiting', 'delayed', 'active'], limit = 1000): Promise<Array<QueuedJob<D, N>>> {
    const statuses = [...new Set((Array.isArray(states) ? states : [states]).flatMap(stateToStatuses))];
    if (!statuses.length) return [];
    const client = await durableClient();
    const rows = await client.listWorkflows({
      queueName: this.queueNames, status: statuses as never, loadInput: true, limit, applicationName: DURABLE_APP_NAME
    });
    return rows.map((row) => this.fromStatus(row)).filter((job): job is QueuedJob<D, N> => Boolean(job));
  }

  async getJobCounts(...states: string[]): Promise<Record<string, number>> {
    const client = await durableClient();
    const counts: Record<string, number> = {};
    for (const state of states) {
      const statuses = stateToStatuses(state);
      counts[state] = statuses.length ? (await client.listWorkflows({
        queueName: this.queueNames, status: statuses as never, loadInput: false, loadOutput: false, limit: 1000,
        applicationName: DURABLE_APP_NAME
      })).length : 0;
    }
    return counts;
  }

  /** Removes a waiting, delayed or finished job; a running one can't be removed. */
  async remove(id: string): Promise<number> {
    const job = await this.getJob(id);
    if (!job) return 0;
    const client = await durableClient();
    const status = (await client.getWorkflow(job.id))?.status;
    if (status && ACTIVE_STATUSES.has(status)) throw new Error(`Job ${id} is running and can't be removed.`);
    if (status === 'ENQUEUED' || status === 'DELAYED') await client.cancelWorkflow(job.id);
    await client.deleteWorkflow(job.id);
    return 1;
  }

  /** The client is shared by the process; closing a queue releases nothing. */
  async close(): Promise<void> {}

  private fromStatus(status: WorkflowStatus): QueuedJob<D, N> | undefined {
    const stored = (status.input as [string, StoredJob<D>] | undefined)?.[1];
    if (!stored || typeof stored !== 'object') return undefined;
    return this.view(status.workflowID, status.queueName ?? this.name, stored);
  }

  view(id: string, queueName: string, stored: StoredJob<D>): QueuedJob<D, N> {
    return {
      id, queueName, name: stored.name as N, data: stored.data, opts: stored.opts, timestamp: stored.timestamp,
      delay: stored.delay, attemptsMade: 0,
      getState: async () => statusToState((await (await durableClient()).getWorkflow(id))?.status),
      remove: async () => { await this.remove(id); }
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Running jobs: the workflow, the workers of this process, launch and shutdown

export type JobHandler = (job: QueuedJob) => Promise<void>;

interface WorkerEntry { handler: JobHandler; maintenance: boolean }
const workers = new Map<string, WorkerEntry>();
const workerWaiters = new Map<string, Array<() => void>>();
let interactiveRunning = 0;
let interactiveProbe: (() => boolean) | undefined;

const baseQueueName = (queueName: string) => queueName.endsWith(MAINTENANCE_SUFFIX)
  ? queueName.slice(0, -MAINTENANCE_SUFFIX.length) : queueName;

async function workerFor(queueName: string): Promise<WorkerEntry> {
  const name = baseQueueName(queueName);
  for (;;) {
    const entry = workers.get(name);
    if (entry) return entry;
    // Work recovered at launch waits here until the runtime has started this queue's worker.
    await new Promise<void>((resolve) => { workerWaiters.set(name, [...(workerWaiters.get(name) ?? []), resolve]); });
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runJobWorkflow(queueName: string, stored: StoredJob): Promise<void> {
  const worker = await workerFor(queueName);
  const maintenance = queueName.endsWith(MAINTENANCE_SUFFIX);
  // A maintenance job leaves the bot to human-facing work: it starts only while no interactive job runs.
  while (maintenance && (interactiveRunning > 0 || interactiveProbe?.())) await sleep(2_000);
  const job: QueuedJob = {
    id: DBOS.workflowID ?? '', queueName, name: stored.name, data: stored.data, opts: stored.opts,
    timestamp: stored.timestamp, delay: stored.delay, attemptsMade: 0, processedOn: Date.now(),
    getState: async () => 'active', remove: async () => { throw new Error('A running job can not be removed.'); }
  };
  if (!maintenance && worker.maintenance) interactiveRunning += 1;
  try {
    await worker.handler(job);
  } finally {
    if (!maintenance && worker.maintenance) interactiveRunning -= 1;
  }
}

const jobWorkflow = DBOS.registerWorkflow(runJobWorkflow, { name: JOB_WORKFLOW, maxRecoveryAttempts: 10 });
void jobWorkflow;

/**
 * Runs `fn` as the job's step, retried like the BullMQ job was (attempts, 5 s doubling backoff). The step's result
 * is recorded, so a recovered job does not run a finished step again.
 */
export function runJobStep<T>(job: QueuedJob, fn: (attempt: number) => Promise<T>): Promise<T> {
  if (workerChannel) return fn(job.attemptsMade + 1); // parent owns runStep and its retry loop
  const attempts = Math.max(1, job.opts.attempts ?? 1);
  let attempt = 0;
  return DBOS.runStep(async () => {
    attempt += 1;
    job.attemptsMade = attempt - 1;
    return fn(attempt);
  }, { name: job.name, retriesAllowed: attempts > 1, maxAttempts: attempts, intervalSeconds: 5, backoffRate: 2 });
}

/** Adds the job again to run at `at` (rate limit or pace): a new workflow, so the queue slot is free meanwhile. */
export async function deferJob(queue: DurableJobQueue, job: QueuedJob, at: number): Promise<void> {
  if (workerChannel) { deferredJobs.set(job, at); return; }
  const deferrals = (job.opts.deferrals ?? 0) + 1;
  await DBOS.runStep(async () => {
    const client = await durableClient();
    const workflowID = `${job.id.replace(/~d\d+$/u, '')}~d${deferrals}`;
    const delay = Math.max(0, at - Date.now());
    await client.enqueue({
      queueName: job.queueName, workflowName: JOB_WORKFLOW, workflowID, appVersion: DURABLE_APP_VERSION,
      applicationName: DURABLE_APP_NAME, ...(delay > 0 ? { delaySeconds: delay / 1000 } : {})
    }, job.queueName, { name: job.name, data: job.data, timestamp: job.timestamp, delay: job.delay,
      opts: { ...job.opts, deferrals } } satisfies StoredJob);
  }, { name: 'defer' });
  void queue;
}

export interface DurableWorkerOptions {
  /** Jobs this process runs at once on the queue. */
  concurrency: number;
  /** How often the queue is polled when idle, in ms. */
  pollMs: number;
  /** The bot queue's maintenance lane (one job at a time, only while no interactive job runs). */
  maintenance?: { pollMs: number } | undefined;
  /** Interactive work the queue does not see (a message being handled), which also holds maintenance back. */
  interactiveActive?: (() => boolean) | undefined;
}

let launched: Promise<void> | undefined;
let launchedQueues: string[] = [];

/** Launches DBOS for a runtime: recovers its unfinished jobs and listens to its queues only. */
export function launchDurableJobs(input: { executorId: string; queues: string[] }): Promise<void> {
  if (workerChannel) return Promise.resolve();
  launched ??= (async () => {
    await ensureDurableSchema();
    launchedQueues = input.queues;
    DBOS.setConfig({
      name: DURABLE_APP_NAME, systemDatabaseUrl: durableSystemDatabaseUrl(), applicationVersion: DURABLE_APP_VERSION,
      executorID: input.executorId, runMigrations: false, listenQueues: input.queues, systemDatabasePoolSize: 6,
      logLevel: 'warn'
    } as never);
    await DBOS.launch();
    logger.info({ executorId: input.executorId, queues: input.queues }, 'Durable job queues launched');
  })().catch((error: unknown) => { launched = undefined; throw error; });
  return launched;
}

/** Whether a human-facing job runs in this process now (or the runtime reports such work): maintenance waits. */
export function interactiveWorkRunning(): boolean {
  return interactiveRunning > 0 || interactiveProbe?.() === true;
}

export function durableJobsLaunched(): boolean {
  return Boolean(workerChannel) || launched !== undefined;
}

const deferredJobs = new WeakMap<QueuedJob, number>();
const registrations: Array<[string, DurableWorkerOptions]> = [];
export function registeredQueues() { return registrations; }

if (workerChannel) workerChannel.handle('job', async (job: QueuedJob) => {
  const local = workers.get(baseQueueName(job.queueName));
  if (!local) throw new Error('Queue unavailable in this worker');
  job.getState = async () => 'active';
  job.remove = async () => { throw new Error('A running job can not be removed.'); };
  await local.handler(job);
  return deferredJobs.get(job);
});

/** Starts running a queue's jobs in this process. */
export async function startDurableWorker(queue: DurableJobQueue, handler: JobHandler, options: DurableWorkerOptions): Promise<{ close(): Promise<void> }> {
  if (workerChannel) {
    const { interactiveActive, ...settings } = options;
    interactiveProbe ??= interactiveActive;
    registrations.push([queue.name, settings]);
    workers.set(queue.name, { handler, maintenance: Boolean(options.maintenance) });
    return { close: async () => { workers.delete(queue.name); } };
  }
  if (!launched) throw new Error('Durable job queues are not launched in this process.');
  await launched;
  if (!launchedQueues.includes(queue.name)) throw new Error(`This process does not listen to ${queue.name}.`);
  if (options.interactiveActive) interactiveProbe = options.interactiveActive;
  workers.set(queue.name, { handler, maintenance: options.maintenance !== undefined });
  for (const resolve of workerWaiters.get(queue.name) ?? []) resolve();
  workerWaiters.delete(queue.name);
  await DBOS.registerQueue(queue.name, { workerConcurrency: options.concurrency, minPollingIntervalMs: options.pollMs, onConflict: 'always_update' });
  if (options.maintenance) {
    await DBOS.registerQueue(queue.name + MAINTENANCE_SUFFIX, { workerConcurrency: 1, minPollingIntervalMs: options.maintenance.pollMs, onConflict: 'always_update' });
  }
  return {
    close: async () => {
      // Jobs dequeued after this wait for a worker and are recovered by the next start.
      workers.delete(queue.name);
    }
  };
}

/** Deletes finished jobs of this process's queues older than the retention. */
export async function pruneDurableJobs(now = Date.now()): Promise<number> {
  if (!launchedQueues.length) return 0;
  const client = await durableClient();
  let deleted = 0;
  for (let round = 0; round < 20; round += 1) {
    const rows = await client.listWorkflows({
      queueName: launchedQueues.flatMap((name) => [name, name + MAINTENANCE_SUFFIX]),
      status: ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'],
      completedBefore: new Date(now - RETENTION_MS).toISOString(), loadInput: false, loadOutput: false, limit: 500,
      applicationName: DURABLE_APP_NAME
    });
    if (!rows.length) break;
    await client.deleteWorkflows(rows.map((row) => row.workflowID));
    deleted += rows.length;
  }
  return deleted;
}

export async function shutdownDurableJobs(): Promise<void> {
  workers.clear();
  if (launched) {
    await launched.catch(() => undefined);
    await DBOS.shutdown({ workflowCompletionTimeoutMS: 20_000 }).catch((error: unknown) => logger.warn({ error }, 'DBOS shutdown failed'));
    launched = undefined;
  }
  await closeDurableClient();
}

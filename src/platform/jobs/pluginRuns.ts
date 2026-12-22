import { workerChannel } from '../pluginRuntime/worker/channel';
import { runFunction } from '../pluginRuntime/worker/durable';
import { AsyncResource } from 'node:async_hooks';
import { DBOS, type WorkflowStatus } from '@dbos-inc/dbos-sdk';
import type {
  DurableCallOutcome, DurableFunction, DurableJson, DurableRun, DurableRunState, DurableRunStatus, DurableStartOptions,
  DurableStepRetry, PluginDurable, PluginDurableFunctions
} from '../../../packages/plugin-sdk/src/durable';
import { DURABLE_FUNCTION_NAME_PATTERN, DURABLE_KEY_MAX_LENGTH } from '../../../packages/plugin-sdk/src/durable';
import { logger } from '../logging/logger';
import { DURABLE_APP_NAME, DURABLE_APP_VERSION, durableClient, interactiveWorkRunning } from './durableQueue';

/**
 * 12-14: plugins' durable functions (plugin SDK durable.ts) on DBOS Transact. Every run is one workflow, `wabp.plugin`,
 * on its bot's `plugin-runs.<binding>` queue:
 *
 * - The workflow id is `p:<plugin>:<name>:<key>:<start time>`, so a key's runs are found by prefix. Its deduplication
 *   id is `p:<plugin>:<name>:<key>`: DBOS holds it while the run is queued or running and frees it when the run ends,
 *   which is "one open run per key".
 * - A run that sleeps or waits holds a queue slot, so the queue admits many runs; what they do at once is limited
 *   in-process instead: steps run STEP_CONCURRENCY at a time, and maintenance steps only while no human-facing work runs.
 * - Plugins load after DBOS launched: a recovered run waits until its plugin registered its functions.
 */
const PLUGIN_RUN_WORKFLOW = 'wabp.plugin';
const RUN_SLOTS = 512;
const STEP_CONCURRENCY = 4;
const HANDLER_WAIT_MS = 15 * 60_000;
const OPEN_STATUSES = ['ENQUEUED', 'DELAYED', 'PENDING'];
const RETENTION_MS = 7 * 24 * 3600_000;

export const pluginRunQueueName = (bindingId: string) => `plugin-runs.${bindingId}`;

interface StoredRun {
  pluginId: string;
  name: string;
  key: string;
  input: DurableJson;
  executionClass: 'interactive' | 'maintenance';
}

// ---------------------------------------------------------------------------------------------------------------
// Functions plugins registered in this process

const functions = new Map<string, DurableFunction<never>>();
const functionWaiters = new Map<string, Array<() => void>>();
const functionKey = (pluginId: string, name: string) => `${pluginId}\u0000${name}`;

/** Called when a plugin loads. A plugin that loads again replaces its functions. */
export function registerPluginDurableFunctions(pluginId: string, declared: PluginDurableFunctions): void {
  for (const [name, fn] of Object.entries(declared)) {
    if (!DURABLE_FUNCTION_NAME_PATTERN.test(name)) throw new Error(`Durable function name "${name}" of ${pluginId} is not valid.`);
    const key = functionKey(pluginId, name);
    functions.set(key, fn);
    for (const resolve of functionWaiters.get(key) ?? []) resolve();
    functionWaiters.delete(key);
  }
}

export function clearPluginDurableFunctions(pluginId?: string): void {
  for (const key of [...functions.keys()]) if (!pluginId || key.startsWith(`${pluginId}\u0000`)) functions.delete(key);
}

export function registeredFunctions() {
  return [...functions.keys()].map(key => key.split('\u0000') as [string, string]);
}

/** Never strand an in-flight workflow when a handler disappears from the next generation. */
export async function assertOpenFunctionsRetained(next: Array<[string, string]>): Promise<void> {
  const retained = new Set(next.map(([pluginId, name]) => functionKey(pluginId, name)));
  for (const [pluginId, name] of registeredFunctions()) {
    if (retained.has(functionKey(pluginId, name))) continue;
    const client = await durableClient();
    const [open] = await client.listWorkflows({
      workflow_id_prefix: `p:${pluginId}:${name}:`, status: OPEN_STATUSES as never,
      limit: 1, loadInput: false, loadOutput: false
    });
    if (open) throw new Error(`Waiting for open runs of ${pluginId} / ${name} to finish`);
  }
}

if (workerChannel) {
  const channel = workerChannel;
  channel.handle('function', (pluginId: string, name: string, info, input, history) => {
    const fn = functions.get(functionKey(pluginId, name));
    if (!fn) throw new Error('Durable function unavailable in this worker');
    return runFunction(channel, fn as DurableFunction, info, input, history);
  });
}

async function functionFor(pluginId: string, name: string): Promise<DurableFunction<never>> {
  const key = functionKey(pluginId, name);
  const found = functions.get(key);
  if (found) return found;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      functionWaiters.set(key, (functionWaiters.get(key) ?? []).filter((entry) => entry !== ready));
      reject(new Error(`Plugin ${pluginId} did not register durable function ${name}.`));
    }, HANDLER_WAIT_MS);
    timer.unref();
    const ready = () => { clearTimeout(timer); resolve(functions.get(key)!); };
    functionWaiters.set(key, [...(functionWaiters.get(key) ?? []), ready]);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Steps: a few at a time per process, maintenance ones while the bot is otherwise idle

let stepsRunning = 0;
const stepWaiters: Array<() => void> = [];
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withStepSlot<T>(maintenance: boolean, fn: () => Promise<T>): Promise<T> {
  while (maintenance && interactiveWorkRunning()) await pause(2_000);
  while (stepsRunning >= STEP_CONCURRENCY) await new Promise<void>((resolve) => stepWaiters.push(resolve));
  stepsRunning += 1;
  try {
    return await fn();
  } finally {
    stepsRunning -= 1;
    stepWaiters.shift()?.();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The workflow

async function runPluginWorkflow(stored: StoredRun): Promise<DurableJson | null> {
  const fn = await functionFor(stored.pluginId, stored.name);
  const workflowID = DBOS.workflowID ?? '';
  const status = await DBOS.getWorkflowStatus(workflowID);
  const maintenance = stored.executionClass === 'maintenance';
  const run: DurableRun = {
    id: workflowID,
    key: stored.key,
    recovery: Math.max(1, status?.recoveryAttempts ?? 1),
    step: <T extends DurableJson | void>(name: string, body: () => Promise<T>, retry?: DurableStepRetry) => {
      const attempts = Math.max(1, Math.floor(retry?.attempts ?? 1));
      return DBOS.runStep(() => withStepSlot(maintenance, body), {
        name, retriesAllowed: attempts > 1, maxAttempts: attempts,
        intervalSeconds: retry?.intervalSeconds ?? 5, backoffRate: retry?.backoff ?? 2
      }) as Promise<T>;
    },
    sleep: (ms: number) => DBOS.sleep(Math.max(0, ms)),
    waitFor: async <T extends DurableJson>(topic: string, timeoutMs: number) => {
      const value = await DBOS.recv<T>(topic, Math.max(0, timeoutMs) / 1000);
      return value ?? undefined;
    },
    now: () => DBOS.now(),
    idempotencyKey: (stepName: string) => `${workflowID}/${stepName}`
  };
  const result = await (fn as DurableFunction)(run, stored.input);
  return result === undefined ? null : result;
}

const pluginWorkflow = DBOS.registerWorkflow(runPluginWorkflow, { name: PLUGIN_RUN_WORKFLOW, maxRecoveryAttempts: 10 });

/**
 * `call` often comes from plugin code that runs inside a job's step, where DBOS refuses to start a workflow. Created at
 * module load, outside any DBOS context, this scope starts the run as a workflow of its own (not a child of the job).
 */
const detached = new AsyncResource('wabp.plugin.call');

let listeningQueue: string | undefined;
/** Starts running plugin runs of this runtime's queue (after launchDurableJobs listed it). */
export async function startPluginRuns(bindingId: string): Promise<void> {
  if (workerChannel) return;
  const queueName = pluginRunQueueName(bindingId);
  await DBOS.registerQueue(queueName, { workerConcurrency: RUN_SLOTS, minPollingIntervalMs: 2_000, onConflict: 'always_update' });
  listeningQueue = queueName;
}

// ---------------------------------------------------------------------------------------------------------------
// What a plugin gets

// Keys are encoded: a key with a colon must not share another key's prefix.
const runPrefix = (pluginId: string, name: string, key: string) => `p:${pluginId}:${name}:${encodeURIComponent(key)}:`;

const stateOf = (status: string): DurableRunState => {
  switch (status) {
    case 'ENQUEUED': case 'DELAYED': return 'pending';
    case 'PENDING': return 'running';
    case 'SUCCESS': return 'succeeded';
    case 'CANCELLED': return 'cancelled';
    default: return 'failed';
  }
};
const statusesOf = (state: DurableRunState): string[] => {
  switch (state) {
    case 'pending': return ['ENQUEUED', 'DELAYED'];
    case 'running': return ['PENDING'];
    case 'succeeded': return ['SUCCESS'];
    case 'cancelled': return ['CANCELLED'];
    case 'failed': return ['ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'];
  }
};

function describe(row: WorkflowStatus, pluginId: string): DurableRunStatus {
  const rest = row.workflowID.slice(`p:${pluginId}:`.length);
  const name = rest.slice(0, rest.indexOf(':'));
  const key = decodeURIComponent(rest.slice(name.length + 1, rest.lastIndexOf(':')));
  const error = row.error === undefined || row.error === null ? undefined
    : typeof row.error === 'string' ? row.error : (row.error as { message?: string }).message ?? String(row.error);
  return { name, key, state: stateOf(row.status), ...(error ? { error } : {}), updatedAt: row.updatedAt ?? row.createdAt };
}

function checkKey(name: string, key: string): void {
  if (!DURABLE_FUNCTION_NAME_PATTERN.test(name)) throw new Error(`Durable function name "${name}" is not valid.`);
  if (!key || key.length > DURABLE_KEY_MAX_LENGTH) throw new Error(`Durable key must have 1 to ${DURABLE_KEY_MAX_LENGTH} characters.`);
}

async function openRun(pluginId: string, name: string, key: string): Promise<WorkflowStatus | undefined> {
  const client = await durableClient();
  const [row] = await client.listWorkflows({
    workflow_id_prefix: runPrefix(pluginId, name, key), status: OPEN_STATUSES as never, sortDesc: true, limit: 1,
    loadInput: false, loadOutput: false
  });
  return row;
}

/** The durable capability bound to one plugin on one bot. */
export function pluginDurable(pluginId: string, bindingId: string): PluginDurable {
  const queueName = pluginRunQueueName(bindingId);
  return {
    async start(name: string, key: string, input: DurableJson, options: DurableStartOptions = {}) {
      checkKey(name, key);
      const client = await durableClient();
      const workflowID = `${runPrefix(pluginId, name, key)}${Date.now().toString(36)}`;
      const delay = options.at ? Math.max(0, options.at.getTime() - Date.now()) : 0;
      const stored: StoredRun = { pluginId, name, key, input, executionClass: options.executionClass ?? 'maintenance' };
      const handle = await client.enqueue({
        queueName, workflowName: PLUGIN_RUN_WORKFLOW, workflowID, appVersion: DURABLE_APP_VERSION,
        applicationName: DURABLE_APP_NAME, deduplicationID: runPrefix(pluginId, name, key), duplicationPolicy: 'return-existing',
        ...(delay > 0 ? { delaySeconds: delay / 1000 } : {})
      }, stored);
      return handle.workflowID === workflowID ? 'started' : 'running';
    },
    async call<Result extends DurableJson = DurableJson>(name: string, key: string, input: DurableJson,
      options: { timeoutMs?: number | undefined; executionClass?: 'interactive' | 'maintenance' | undefined } = {}): Promise<DurableCallOutcome<Result>> {
      checkKey(name, key);
      if (workerChannel) return workerChannel.call<DurableCallOutcome<Result>>('call', pluginId, name, key, input, options);
      if (await openRun(pluginId, name, key)) return { status: 'running' };
      const workflowID = `${runPrefix(pluginId, name, key)}${Date.now().toString(36)}c`;
      const stored: StoredRun = { pluginId, name, key, input, executionClass: options.executionClass ?? 'interactive' };
      const handle = await detached.runInAsyncScope(() => DBOS.startWorkflow(pluginWorkflow, { workflowID })(stored));
      const timeoutMs = Math.max(0, options.timeoutMs ?? 60_000);
      let timer: NodeJS.Timeout | undefined;
      const waited = await Promise.race([
        handle.getResult().then((result) => ({ done: true as const, result })),
        new Promise<{ done: false }>((resolve) => { timer = setTimeout(() => resolve({ done: false }), timeoutMs); timer.unref(); })
      ]).finally(() => { if (timer) clearTimeout(timer); });
      if (!waited.done) return { status: 'running' };
      return { status: 'completed', result: (waited.result ?? undefined) as Result | undefined };
    },
    async signal(name: string, key: string, topic: string, value: DurableJson) {
      checkKey(name, key);
      const open = await openRun(pluginId, name, key);
      if (!open) return false;
      const client = await durableClient();
      await client.send(open.workflowID, value, topic);
      return true;
    },
    async cancel(name: string, key: string) {
      checkKey(name, key);
      const open = await openRun(pluginId, name, key);
      if (!open) return false;
      const client = await durableClient();
      await client.cancelWorkflow(open.workflowID);
      return true;
    },
    async status(name: string, key: string) {
      checkKey(name, key);
      const client = await durableClient();
      const [row] = await client.listWorkflows({
        // The output holds a failed run's error; runs return nothing, so it is small.
        workflow_id_prefix: runPrefix(pluginId, name, key), sortDesc: true, limit: 1, loadInput: false, loadOutput: true
      });
      return row ? describe(row, pluginId) : undefined;
    },
    async runOpen(runId: string) {
      if (typeof runId !== 'string' || !runId || runId.length > 600) return false;
      const status = await (await durableClient()).getWorkflow(runId);
      return Boolean(status && (OPEN_STATUSES as readonly string[]).includes(status.status));
    },
    async list(filter = {}) {
      if (filter.name && !DURABLE_FUNCTION_NAME_PATTERN.test(filter.name)) throw new Error(`Durable function name "${filter.name}" is not valid.`);
      const client = await durableClient();
      const rows = await client.listWorkflows({
        workflow_id_prefix: filter.name ? `p:${pluginId}:${filter.name}:` : `p:${pluginId}:`,
        status: (filter.state ? statusesOf(filter.state) : [...OPEN_STATUSES, 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']) as never,
        sortDesc: true, limit: Math.min(Math.max(1, filter.limit ?? 100), 500), loadInput: false, loadOutput: true
      });
      return rows.map((row) => describe(row, pluginId));
    }
  };
}

/** Deletes this runtime's finished plugin runs older than the retention. */
export async function prunePluginRuns(now = Date.now()): Promise<number> {
  if (!listeningQueue) return 0;
  const client = await durableClient();
  let deleted = 0;
  for (let round = 0; round < 20; round += 1) {
    const rows = await client.listWorkflows({
      queueName: listeningQueue, status: ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'] as never,
      completedBefore: new Date(now - RETENTION_MS).toISOString(), loadInput: false, loadOutput: false, limit: 500,
      applicationName: DURABLE_APP_NAME
    });
    if (!rows.length) break;
    await client.deleteWorkflows(rows.map((row) => row.workflowID));
    deleted += rows.length;
  }
  if (deleted) logger.info({ deleted }, 'Pruned finished plugin runs');
  return deleted;
}

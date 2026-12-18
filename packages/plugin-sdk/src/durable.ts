/**
 * Core API 0.3.95: durable functions. A plugin names its long-running work (deliver an announcement, close a poll,
 * repair a calendar entry) and the host runs it on DBOS Transact: started once per key, recovered after a crash or a
 * restart, each finished step recorded so a recovered run goes on from the step that did not finish.
 *
 * It replaces the claim tables plugins kept for this (claim, lease, retry delays, uncertain marks, recovery sweeps):
 *
 *     claimX(key) → act → completeX(key) / markXUncertain(key)
 *
 * becomes
 *
 *     durable.start('deliverX', key, input)   // where the claim was taken
 *     deliverX: async (run, input) => { await run.step('send', () => send(input, run.idempotencyKey('send'))); … }
 *
 * Rules:
 * - Input, step results and signals are JSON and small: ids and short values, never message bodies or media.
 * - Work outside a step may run again on recovery: read the clock, random values and the database inside steps.
 * - A step may itself run twice after a crash (the host can not know whether its last attempt finished). A step that
 *   sends passes `run.idempotencyKey(stepName)` to the send, so the transport's receipts make the second send a no-op.
 * - Plugin state stays in the plugin's own database; the run only orders the work.
 * - Changing a function's steps while runs are open: add steps at the end, or give the function a new name.
 */

/** A JSON value: what a durable function's input, its step results and its signals may hold. */
export type DurableJson = string | number | boolean | null | DurableJson[] | { [key: string]: DurableJson | undefined };

export interface DurableStepRetry {
  /** Attempts in all, the first one included (default 1: no retry). */
  attempts?: number | undefined;
  /** Seconds before the second attempt (default 5); each later wait is `backoff` times longer (default 2). */
  intervalSeconds?: number | undefined;
  backoff?: number | undefined;
}

export interface DurableRun {
  /**
   * Core API 0.3.96: this run's own id, the same after the host recovered it. A plugin record the run holds (a claim)
   * can name it as its owner: while `durable.runOpen(id)` is true the run is alive or will be recovered.
   */
  readonly id: string;
  /** The key the run was started with: one run per (function, key) at a time. */
  readonly key: string;
  /** Which attempt of the whole run this is: 1, or more after the host recovered it. */
  readonly recovery: number;
  /** Runs `fn` once: on recovery a finished step returns its recorded result without running again. */
  step<T extends DurableJson | void>(name: string, fn: () => Promise<T>, retry?: DurableStepRetry): Promise<T>;
  /** Waits durably: a restart in between does not shorten or lose the wait. */
  sleep(ms: number): Promise<void>;
  /** Waits for `signal(name, key, topic, value)` up to `timeoutMs`; undefined when it timed out. */
  waitFor<T extends DurableJson>(topic: string, timeoutMs: number): Promise<T | undefined>;
  /** The time, recorded once: the same value again on recovery. */
  now(): Promise<number>;
  /** A stable key for a step's side effect (a send), the same for every attempt of this run and step. */
  idempotencyKey(stepName: string): string;
}

/** Returns nothing, or a small JSON result that `call` hands back (Core API 0.3.96). */
export type DurableFunction<Input extends DurableJson = DurableJson> = (run: DurableRun, input: Input) => Promise<DurableJson | void>;

/** What `call` reports: the run's result, or that a run of the key is still open (another caller's, or this one past its wait). */
export type DurableCallOutcome<Result extends DurableJson = DurableJson> =
  | { status: 'completed'; result: Result | undefined }
  | { status: 'running' };

export interface DurableStartOptions {
  /** Start no earlier than this. */
  at?: Date | undefined;
  /** As for plugin jobs: interactive work goes first, maintenance runs while the bot is otherwise idle. */
  executionClass?: 'interactive' | 'maintenance' | undefined;
  /** The run's chat, for the pace gate and the console. */
  groupWid?: string | undefined;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
}

export type DurableRunState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface DurableRunStatus {
  name: string;
  key: string;
  state: DurableRunState;
  /** The error of a failed run. */
  error?: string | undefined;
  updatedAt: number;
}

/** What the host gives a plugin: start, signal and look at its own runs. */
export interface PluginDurable {
  /**
   * Starts `name` for `key`. While a run of (name, key) is open it is not started again: `'running'` is returned.
   * Once that run finished, the same key starts a new run.
   */
  start(name: string, key: string, input: DurableJson, options?: DurableStartOptions): Promise<'started' | 'running'>;
  /**
   * Core API 0.3.96: runs `name` for `key` now, in this process, and waits up to `timeoutMs` (default 60 s) for its result,
   * for work the caller acts on at once (a send whose message id it records). The run is recorded like a started one:
   * after a crash the host goes on with it from the step that did not finish, and the caller's next `call` for the key
   * sees `'running'` until it ended. A run of the key already open gives `'running'` at once; a run that throws makes
   * `call` throw. Two callers at the very same moment can both start a run: the plugin's own record (a claim row) still
   * decides which one acts.
   */
  call<Result extends DurableJson = DurableJson>(name: string, key: string, input: DurableJson,
    options?: { timeoutMs?: number | undefined; executionClass?: 'interactive' | 'maintenance' | undefined }): Promise<DurableCallOutcome<Result>>;
  /** Delivers `value` to the open run of (name, key) waiting on `topic`; kept until it waits, dropped when none is open. */
  signal(name: string, key: string, topic: string, value: DurableJson): Promise<boolean>;
  /** Cancels the open run of (name, key); its running step finishes, no later step starts. */
  cancel(name: string, key: string): Promise<boolean>;
  /** The latest run of (name, key), if any is kept (finished runs are kept 7 days). */
  status(name: string, key: string): Promise<DurableRunStatus | undefined>;
  /**
   * Core API 0.3.96: whether the run with this id (a durable run's `run.id`, or a plugin job's `runId`) is still open:
   * waiting, running, or interrupted by a crash and due to be recovered. A record owned by a run that is no longer open
   * was left behind (the run failed or was cancelled): it may be taken over at once, with no lease to wait out.
   */
  runOpen(runId: string): Promise<boolean>;
  /** Open and failed runs of this plugin, newest first. */
  list(filter?: { name?: string | undefined; state?: DurableRunState | undefined; limit?: number | undefined }): Promise<DurableRunStatus[]>;
}

export interface PluginDurableContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** Core API 0.3.95: present when the host runs durable functions (`call` since 0.3.96). */
  durable?: PluginDurable | undefined;
}

/** Declared by the plugin: its durable functions by name. The host registers them at load, before any run recovers. */
export type PluginDurableFunctions = Record<string, DurableFunction<never>>;

export const DURABLE_FUNCTION_NAME_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;
export const DURABLE_KEY_MAX_LENGTH = 200;

/** Narrows the host's durable capability, failing clearly on a host older than Core API 0.3.95. */
export function requireDurable(context: PluginDurableContext): PluginDurable {
  if (!context.durable) throw new Error('This plugin needs durable functions (waap Core API 0.3.95 or later).');
  return context.durable;
}

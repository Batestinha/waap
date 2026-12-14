import type {
  DurableCallOutcome, DurableFunction, DurableJson, DurableRun, DurableRunState, DurableRunStatus, PluginDurable,
  PluginDurableFunctions
} from './durable';

/**
 * Core API 0.3.96: durable functions in memory, for plugin tests. Runs start at once in this process; each step runs
 * once; sleeps end at once (the time `now()` reports moves on by the sleep); `waitFor` takes a signal sent before or
 * while it waits, and times out at once when none came and `drain` is waiting. Nothing survives the process, so a test
 * of recovery replays a run with `replay`, which returns the recorded step results instead of running the steps.
 */
export interface MemoryDurable extends PluginDurable {
  /** Waits until no run is open. */
  drain(): Promise<void>;
  /** Every run so far, oldest first. */
  readonly runs: ReadonlyArray<MemoryDurableRun>;
  /** Runs a finished run's function again with its recorded steps, as the host would after a crash at `afterStep`. */
  replay(run: MemoryDurableRun, afterStep: number): Promise<DurableJson | undefined>;
}

export interface MemoryDurableRun {
  /** As `run.id`: the same in a replay of this run. */
  id: string;
  name: string;
  key: string;
  input: DurableJson;
  state: DurableRunState;
  steps: Array<{ name: string; result: unknown }>;
  result?: DurableJson | undefined;
  error?: string | undefined;
}

export function createMemoryDurable(functions: PluginDurableFunctions, options: { now?: () => number } = {}): MemoryDurable {
  const runs: MemoryDurableRun[] = [];
  const open = new Map<string, Promise<void>>();
  const signals = new Map<string, Map<string, DurableJson[]>>();
  const waiters = new Map<string, Map<string, (value: DurableJson | undefined) => void>>();
  let draining = false;
  let offset = 0;
  const clock = () => (options.now?.() ?? Date.now()) + offset;
  const id = (name: string, key: string) => `${name}\u0000${key}`;

  function makeRun(record: MemoryDurableRun, recorded?: Array<{ name: string; result: unknown }>, recovery = 1): DurableRun {
    let index = 0;
    return {
      id: record.id,
      key: record.key,
      recovery,
      async step(stepName, body, retry) {
        const position = index++;
        if (recorded && position < recorded.length) return recorded[position]!.result as never;
        const attempts = Math.max(1, retry?.attempts ?? 1);
        for (let attempt = 1; ; attempt += 1) {
          try {
            const result = await body();
            record.steps.push({ name: stepName, result });
            return result;
          } catch (error) {
            if (attempt >= attempts) throw error;
          }
        }
      },
      async sleep(ms) { offset += Math.max(0, ms); },
      async waitFor(topic) {
        const queued = signals.get(id(record.name, record.key))?.get(topic);
        if (queued?.length) return queued.shift() as never;
        if (draining) return undefined;
        return new Promise((resolve) => {
          const byTopic = waiters.get(id(record.name, record.key)) ?? new Map();
          byTopic.set(topic, resolve as (value: DurableJson | undefined) => void);
          waiters.set(id(record.name, record.key), byTopic);
        });
      },
      async now() { return clock(); },
      idempotencyKey: (stepName) => `${record.id}/${stepName}`
    };
  }

  async function execute(record: MemoryDurableRun): Promise<void> {
    const fn = functions[record.name] as DurableFunction | undefined;
    if (!fn) throw new Error(`No durable function ${record.name}.`);
    record.state = 'running';
    try {
      const result = await fn(makeRun(record), record.input);
      record.result = result === undefined ? undefined : result;
      record.state = 'succeeded';
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error);
      record.state = 'failed';
      throw error;
    }
  }

  function begin(name: string, key: string, input: DurableJson): { record: MemoryDurableRun; done: Promise<void> } {
    const record: MemoryDurableRun = { id: `memory:${name}:${key}:${runs.length}`, name, key, input, state: 'pending', steps: [] };
    runs.push(record);
    const done = execute(record).finally(() => open.delete(id(name, key)));
    open.set(id(name, key), done.catch(() => undefined));
    return { record, done };
  }

  const status = (record: MemoryDurableRun): DurableRunStatus => ({
    name: record.name, key: record.key, state: record.state, ...(record.error ? { error: record.error } : {}), updatedAt: clock()
  });

  return {
    runs,
    async start(name, key, input) {
      if (open.has(id(name, key))) return 'running';
      begin(name, key, input).done.catch(() => undefined);
      return 'started';
    },
    async call<Result extends DurableJson = DurableJson>(name: string, key: string, input: DurableJson): Promise<DurableCallOutcome<Result>> {
      if (open.has(id(name, key))) return { status: 'running' };
      const { record, done } = begin(name, key, input);
      await done;
      return { status: 'completed', result: record.result as Result | undefined };
    },
    async signal(name, key, topic, value) {
      if (!open.has(id(name, key))) return false;
      const waiter = waiters.get(id(name, key))?.get(topic);
      if (waiter) { waiters.get(id(name, key))!.delete(topic); waiter(value); return true; }
      const byTopic = signals.get(id(name, key)) ?? new Map<string, DurableJson[]>();
      byTopic.set(topic, [...(byTopic.get(topic) ?? []), value]);
      signals.set(id(name, key), byTopic);
      return true;
    },
    async cancel(name, key) {
      const record = [...runs].reverse().find((run) => run.name === name && run.key === key && (run.state === 'pending' || run.state === 'running'));
      if (!record) return false;
      record.state = 'cancelled';
      return true;
    },
    async runOpen(runId) {
      const record = runs.find((run) => run.id === runId);
      return Boolean(record && (record.state === 'pending' || record.state === 'running'));
    },
    async status(name, key) {
      const record = [...runs].reverse().find((run) => run.name === name && run.key === key);
      return record ? status(record) : undefined;
    },
    async list(filter = {}) {
      return [...runs].reverse()
        .filter((run) => (!filter.name || run.name === filter.name) && (filter.state ? run.state === filter.state : run.state !== 'succeeded' && run.state !== 'cancelled'))
        .slice(0, filter.limit ?? 100).map(status);
    },
    async drain() {
      draining = true;
      try {
        for (const byTopic of waiters.values()) for (const resolve of byTopic.values()) resolve(undefined);
        waiters.clear();
        while (open.size) await Promise.all([...open.values()]);
      } finally {
        draining = false;
      }
    },
    async replay(run, afterStep) {
      const fn = functions[run.name] as DurableFunction | undefined;
      if (!fn) throw new Error(`No durable function ${run.name}.`);
      const record: MemoryDurableRun = { ...run, steps: run.steps.slice(0, afterStep), state: 'running' };
      const result = await fn(makeRun(record, run.steps.slice(0, afterStep), 2), run.input);
      return result === undefined ? undefined : result;
    }
  };
}

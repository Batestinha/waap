import { randomUUID } from 'node:crypto';
import type { DurableFunction, DurableJson, DurableRun, DurableStepRetry } from '../../../../packages/plugin-sdk/src/durable';
import { Channel, deferred, failure, restore } from './channel';
import type { Dispatch } from './dispatch';

type Operation = { kind: 'step'; name: string; retry?: DurableStepRetry | undefined } |
  { kind: 'sleep'; ms: number } | { kind: 'wait'; topic: string; ms: number } | { kind: 'now' };
type RecordEntry = { key: string; value?: unknown; error?: ReturnType<typeof failure> };
type Yield = { kind: 'done'; result: DurableJson | void } | { kind: 'park'; result: Promise<unknown> };

/**
 * DBOS owns the workflow and all waits in the persistent process. A worker only holds a dispatch
 * lease while executing JS. When a wait crosses a replacement, rebuild the continuation by
 * replaying the recorded, small JSON results. Never repeat a completed DBOS step or signal read.
 */
export async function runInWorker<T extends { channel: Channel }>(
  dispatch: Dispatch<T>, pluginId: string, name: string, run: DurableRun, input: DurableJson
): Promise<DurableJson | void> {
  const history: RecordEntry[] = [];
  let previous: Channel | undefined;
  let wake = deferred<unknown>();
  let outcome = deferred<Yield>();
  let forget: (() => void) | undefined;
  let answer: unknown;
  const tag = 'run:' + run.id;
  try {
    for (;;) {
      const part: Yield = await dispatch.run(async ({ channel }) => {
        outcome = deferred<Yield>();
        const segment = outcome;
        if (previous === channel) {
          wake.resolve(answer);
        } else {
          previous = channel;
          forget?.();
          forget = channel.handle(tag, async (op: Operation, index: number, body: string) => {
            if (index !== history.length) throw new Error('Non-sequential durable operation');
            const key = operationKey(op);
            if (op.kind === 'sleep' || op.kind === 'wait') {
              wake = deferred<unknown>();
              const result = op.kind === 'sleep' ? run.sleep(op.ms) : run.waitFor(op.topic, op.ms);
              outcome.resolve({ kind: 'park', result: result.then(value => {
                history.push({ key, value });
                return value;
              }) });
              return wake.promise;
            }
            const entry: RecordEntry = { key };
            history.push(entry);
            try {
              entry.value = op.kind === 'now' ? await run.now() :
                await run.step(op.name, () => channel.call<DurableJson>(body), op.retry);
              return entry.value;
            } catch (error) {
              // Functions can catch a failed step, then wait. Replay that same branch after a swap.
              entry.error = failure(error);
              throw error;
            }
          });
          const info = { id: run.id, key: run.key, recovery: run.recovery };
          void channel.call<DurableJson>('function', pluginId, name, info, input, history)
            .then(result => { if (previous === channel) outcome.resolve({ kind: 'done', result }); },
              error => { if (previous === channel) outcome.reject(error); });
        }
        return segment.promise;
      });
      if (part.kind === 'done') return part.result;
      answer = await part.result;
    }
  } finally { forget?.(); }
}

function operationKey(op: Operation): string {
  return op.kind === 'step' ? 'step:' + op.name : op.kind === 'wait' ? 'wait:' + op.topic : op.kind;
}

export async function runFunction(channel: Channel, fn: DurableFunction, info: Pick<DurableRun, 'id' | 'key' | 'recovery'>,
  input: DurableJson, history: RecordEntry[]) {
  let index = 0;
  async function invoke<T>(op: Operation, body?: () => Promise<T>): Promise<T> {
    const current = index++;
    const saved = history[current];
    if (saved) {
      if (saved.key !== operationKey(op)) throw new Error('Durable function changed its open step sequence');
      if (saved.error) throw restore(saved.error);
      return saved.value as T;
    }
    const token = randomUUID();
    const remove = body && channel.handle(token, body);
    try {
      return await channel.call<T>('run:' + info.id, op, current, token);
    } finally { remove?.(); }
  }
  const run: DurableRun = {
    ...info,
    step: (name, body, retry) => invoke({ kind: 'step', name, retry }, body),
    sleep: ms => invoke({ kind: 'sleep', ms }),
    waitFor: (topic, ms) => invoke({ kind: 'wait', topic, ms }),
    now: () => invoke({ kind: 'now' }),
    idempotencyKey: step => info.id + '/' + step
  };
  const result = await fn(run, input);
  if (index < history.length) throw new Error('Durable function omitted open steps');
  return result;
}

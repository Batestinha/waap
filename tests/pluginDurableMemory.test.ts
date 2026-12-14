import { describe, expect, it } from 'vitest';
import { createMemoryDurable } from '../packages/plugin-sdk/src/durable-testing';
import type { DurableRun } from '../packages/plugin-sdk/src/durable';

describe('in-memory durable functions for plugin tests', () => {
  it('starts once per open key, calls with a result, signals and drains', async () => {
    const sent: string[] = [];
    const durable = createMemoryDurable({
      deliver: async (run: DurableRun, input: { text: string }) => {
        const id = await run.step('send', async () => { sent.push(input.text); return `m-${input.text}`; });
        return { id };
      },
      lifecycle: async (run: DurableRun) => {
        const vote = await run.waitFor<{ choice: string }>('vote', 60_000);
        await run.step('close', async () => { sent.push(`close:${vote?.choice ?? 'none'}`); });
      }
    } as never);
    expect(await durable.call('deliver', 'k', { text: 'a' })).toEqual({ status: 'completed', result: { id: 'm-a' } });
    expect(await durable.start('lifecycle', 'p', {})).toBe('started');
    expect(await durable.start('lifecycle', 'p', {})).toBe('running');
    expect(await durable.call('lifecycle', 'p', {})).toEqual({ status: 'running' });
    expect(await durable.signal('lifecycle', 'p', 'vote', { choice: 'yes' })).toBe(true);
    await durable.drain();
    expect(sent).toEqual(['a', 'close:yes']);
    expect((await durable.status('lifecycle', 'p'))?.state).toBe('succeeded');
    await durable.start('lifecycle', 'q', {});
    await durable.drain();
    expect(sent).toContain('close:none');
  });

  it('replays a run with its recorded steps, as after a crash', async () => {
    let sends = 0;
    const durable = createMemoryDurable({
      deliver: async (run: DurableRun) => {
        const id = await run.step('send', async () => { sends += 1; return 'm1'; });
        const recorded = await run.step('record', async () => `recorded:${id}`);
        return recorded;
      }
    } as never);
    await durable.call('deliver', 'k', {});
    expect(await durable.replay(durable.runs[0]!, 1)).toBe('recorded:m1');
    expect(sends).toBe(1);
  });

  it('retries a step as asked and reports a failed run', async () => {
    let tries = 0;
    const durable = createMemoryDurable({
      flaky: async (run: DurableRun) => { await run.step('t', async () => { tries += 1; if (tries < 3) throw new Error('no'); }, { attempts: 3 }); },
      broken: async (run: DurableRun) => { await run.step('t', async () => { throw new Error('always'); }); }
    } as never);
    await durable.call('flaky', 'f', {});
    expect(tries).toBe(3);
    await expect(durable.call('broken', 'b', {})).rejects.toThrow('always');
    expect((await durable.list({ state: 'failed' })).map((run) => run.key)).toEqual(['b']);
  });

  it('names each run by an id that a replay keeps and that is open only while the run is', async () => {
    const seen: Array<[string, boolean]> = [];
    let durable: ReturnType<typeof createMemoryDurable>;
    durable = createMemoryDurable({
      owner: async (run: DurableRun) => { seen.push([run.id, await durable.runOpen(run.id)]); }
    } as never);
    await durable.call('owner', 'k', {});
    expect(seen[0]![1]).toBe(true);
    expect(await durable.runOpen(seen[0]![0])).toBe(false);
    await durable.replay(durable.runs[0]!, 0);
    expect(seen[1]![0]).toBe(seen[0]![0]);
  });
});

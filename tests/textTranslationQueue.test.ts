import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaTextTranslationJobStore, TEXT_TRANSLATION_JOB_TYPE, MemoryTextTranslationJobStore, TextTranslationQueue, type TextTranslationRunner, type TextTranslationTarget } from '../src/platform/operatorConsole/controlCatalog/textTranslationQueue';

const target: TextTranslationTarget = { kind: 'plugin-profile-config', controlId: 'plugin.example.profiles', runtimeBindingId: 'runtime-1', pluginId: 'example', profileId: 'scope-1' };

function harness(run: TextTranslationRunner = async (_target, fieldIds, commit) => commit(fieldIds)) {
  const store = new MemoryTextTranslationJobStore();
  const runner = vi.fn(run);
  const queue = new TextTranslationQueue({ store, run: runner });
  const save = (ids: string[]) => queue.withLock(target, () => queue.schedule(target, ids));
  return { store, runner, queue, save };
}

describe('saved text translation queue (12-09)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-09T10:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('translates once editing has paused for 30 s, with every field saved meanwhile', async () => {
    const h = harness();
    await h.save(['a']);
    await vi.advanceTimersByTimeAsync(20_000);
    await h.save(['b']);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(h.runner).not.toHaveBeenCalled();
    expect(await h.queue.status(target)).toMatchObject({ pending: 2, attempts: 0, dueAt: '2026-12-09T10:00:50.000Z' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.runner).toHaveBeenCalledTimes(1);
    expect(h.runner.mock.calls[0]![1]).toEqual(['a', 'b']);
    expect(await h.queue.status(target)).toEqual({ pending: 0, attempts: 0, lastTranslatedAt: '2026-12-09T10:00:50.000Z' });
  });

  it('waits at most 2 minutes while saves keep coming', async () => {
    const h = harness();
    for (let second = 0; second <= 140; second += 20) {
      await h.save([`field-${second}`]);
      await vi.advanceTimersByTimeAsync(20_000);
      if (second < 100) expect(h.runner).not.toHaveBeenCalled();
    }
    expect(h.runner.mock.calls[0]![1]).toEqual(['field-0', 'field-20', 'field-40', 'field-60', 'field-80', 'field-100']);
  });

  it('retries a failed translation after a growing pause that more typing does not shorten', async () => {
    let fail = true;
    const h = harness(async (_target, fieldIds, commit) => {
      if (fail) throw Object.assign(new Error('Automatic translation to en failed.'), { targetLocale: 'en' });
      await commit(fieldIds);
    });
    await h.save(['a']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await h.queue.status(target)).toMatchObject({ pending: 1, attempts: 1, lastError: 'No AI account translated it to en.', dueAt: '2026-12-09T10:01:30.000Z' });
    await h.save(['b']);
    expect((await h.queue.status(target)).dueAt).toBe('2026-12-09T10:01:30.000Z');
    await h.queue.flush(target);
    expect((await h.queue.status(target)).dueAt).toBe('2026-12-09T10:01:30.000Z');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.runner).toHaveBeenCalledTimes(2);
    expect(await h.queue.status(target)).toMatchObject({ attempts: 2, dueAt: '2026-12-09T10:03:30.000Z' });
    fail = false;
    expect(await h.queue.flush(target, { retryNow: true })).toMatchObject({ pending: 2, dueAt: '2026-12-09T10:01:30.000Z' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.runner).toHaveBeenCalledTimes(3);
    expect(await h.queue.status(target)).toMatchObject({ pending: 0, attempts: 0 });
  });

  it('leaving the editor skips the quiet period', async () => {
    const h = harness();
    await h.save(['a']);
    await vi.advanceTimersByTimeAsync(5_000);
    await h.queue.flush(target);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.runner).toHaveBeenCalledTimes(1);
  });

  it('keeps fields a save changed again while the AI was working', async () => {
    let release: () => void = () => undefined;
    const h = harness(async (_target, fieldIds, commit) => {
      await new Promise<void>(resolve => { release = resolve; });
      // The runner found that "a" changed under it: only "b" is done.
      await commit(fieldIds.filter(id => id !== 'a'));
    });
    await h.save(['a', 'b']);
    await vi.advanceTimersByTimeAsync(30_000);
    await h.save(['a']);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.queue.status(target)).toMatchObject({ pending: 1, dueAt: '2026-12-09T10:01:00.000Z' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.runner).toHaveBeenCalledTimes(2);
    expect(h.runner.mock.calls[1]![1]).toEqual(['a']);
  });

  it('resumes waiting translations after a console restart', async () => {
    const first = harness();
    await first.save(['a']);
    first.queue.stop();
    const runner = vi.fn<TextTranslationRunner>(async (_target, fieldIds, commit) => commit(fieldIds));
    const restarted = new TextTranslationQueue({ store: first.store, run: runner });
    expect(await restarted.start()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(first.runner).not.toHaveBeenCalled();
  });

  it('lets saves and translation commits of one text set take turns', async () => {
    const h = harness();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const slow = h.queue.withLock(target, async () => { order.push('save-1'); await new Promise<void>(resolve => { release = resolve; }); order.push('save-1 done'); });
    const next = h.queue.withLock(target, async () => { order.push('commit'); });
    await vi.advanceTimersByTimeAsync(0);
    release();
    await Promise.all([slow, next]);
    expect(order).toEqual(['save-1', 'save-1 done', 'commit']);
  });
});

it('resumes saved profile translations across both historical selector names', async () => {
  const { profileId, ...rest } = target;
  for (const key of ['scopeId', 'unitId']) {
    const row = { id: 'old', type: TEXT_TRANSLATION_JOB_TYPE,
      payloadJson: { target: { ...rest, [key]: profileId }, fieldIds: ['title'], attempts: 0 } };
    const store = new PrismaTextTranslationJobStore({ jobRecord: {
      findUnique: async () => row, findMany: async () => [row]
    } } as never);
    expect((await store.load('old'))?.target).toEqual(target);
    expect((await store.pending())[0]?.job.target).toEqual(target);
  }
});

import { describe, expect, it, vi } from 'vitest';
import { processBotJob } from '../../src/platform/jobs/botJobProcessor';
import { enqueuePluginJob } from '../../src/platform/jobs/queue';
import { OUTBOX_WAKE_JOB_NAME } from '../../src/platform/outbox/outboxDeliveryQueue';

describe('plugin jobs', () => {
  it('validates assistance before replacing a retained job or scheduling work', async () => {
    const queue = { add: vi.fn(), getJob: vi.fn() };
    const input = { pluginId: 'test.plugin', jobName: 'digest', payload: {}, unitId: 'unit', groupWid: 'one@g.us',
      replaceRetainedTerminalJob: true, dedupeKey: 'one', assistance: { transferable: true, calls: 0 } };
    await expect(enqueuePluginJob(queue as never, input)).rejects.toThrow();
    expect(queue.getJob).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    input.assistance.calls = 3;
    await enqueuePluginJob(queue as never, input);
    expect(queue.add).toHaveBeenCalledWith('plugin.job', expect.objectContaining({
      payload: expect.objectContaining({ assistance: input.assistance })
    }), expect.anything());
  });

  it('enqueuePluginJob creates plugin.job entries with dedupe keys', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const runAt = new Date(Date.now() + 60_000);

    await enqueuePluginJob(queue as never, {
      pluginId: 'test.plugin',
      jobName: 'digest',
      unitId: 'scope-1',
      payload: { ok: true },
      runAt,
      dedupeKey: 'test:plugin:digest'
    });

    expect(queue.add).toHaveBeenCalledWith(
      'plugin.job',
      {
        type: 'plugin.job',
        payload: {
          pluginId: 'test.plugin',
          jobName: 'digest',
          unitId: 'scope-1',
          payload: { ok: true }
        }
      },
      expect.objectContaining({
        jobId: 'test:plugin:digest',
        delay: expect.any(Number)
      })
    );
  });

  it.each(['failed', 'completed'] as const)(
    'replaces a retained %s plugin job under its dedupe ID',
    async (state) => {
      const retainedJob = { getState: vi.fn().mockResolvedValue(state) };
      const queue = {
        getJob: vi.fn().mockResolvedValue(retainedJob),
        // A zero result reproduces a concurrent remove/replacement race. The
        // stable add below must still be attempted and remains idempotent.
        remove: vi.fn().mockResolvedValue(state === 'failed' ? 0 : 1),
        add: vi.fn().mockResolvedValue(undefined)
      };

      await enqueuePluginJob(queue as never, {
        pluginId: 'test.plugin',
        jobName: 'digest',
        payload: { ok: true },
        dedupeKey: 'test:plugin:digest',
        replaceRetainedTerminalJob: true
      });

      expect(queue.getJob).toHaveBeenCalledWith('test:plugin:digest');
      expect(retainedJob.getState).toHaveBeenCalledTimes(1);
      expect(queue.remove).toHaveBeenCalledWith('test:plugin:digest');
      expect(queue.add).toHaveBeenCalledWith(
        'plugin.job',
        expect.any(Object),
        expect.objectContaining({ jobId: 'test:plugin:digest' })
      );
    }
  );

  it.each([
    ['missing', undefined],
    ['unknown', { getState: vi.fn().mockResolvedValue('unknown') }]
  ] as const)('enqueues when the retained plugin job is %s', async (_case, retainedJob) => {
    const queue = {
      getJob: vi.fn().mockResolvedValue(retainedJob),
      remove: vi.fn(),
      add: vi.fn().mockResolvedValue(undefined)
    };

    await enqueuePluginJob(queue as never, {
      pluginId: 'test.plugin',
      jobName: 'digest',
      payload: { ok: true },
      dedupeKey: 'test:plugin:digest',
      replaceRetainedTerminalJob: true
    });

    expect(queue.remove).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it.each([
    'waiting',
    'delayed',
    'active',
    'prioritized',
    'waiting-children'
  ] as const)('preserves a retained live plugin job in the %s state', async (state) => {
    const queue = {
      getJob: vi.fn().mockResolvedValue({
        getState: vi.fn().mockResolvedValue(state)
      }),
      remove: vi.fn(),
      add: vi.fn()
    };

    await enqueuePluginJob(queue as never, {
      pluginId: 'test.plugin',
      jobName: 'digest',
      payload: { ok: true },
      dedupeKey: 'test:plugin:digest',
      replaceRetainedTerminalJob: true
    });

    expect(queue.remove).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('dispatches plugin.job to the plugin event dispatcher', async () => {
    const pluginEvents = {
      dispatchPluginJob: vi.fn().mockResolvedValue(undefined)
    };
    const job = {
      timestamp: 1_700_000_000_000,
      data: {
        type: 'plugin.job',
        payload: {
          pluginId: 'test.plugin',
          jobName: 'digest',
          unitId: 'scope-1',
          payload: { ok: true }
        }
      }
    } as never;

    await processBotJob(job, {
      pluginEvents: pluginEvents as never,
      transport: {} as never,
      outboxQueue: { add: vi.fn() } as never,
      flowEngine: {} as never,
      groups: {} as never,
      contacts: {} as never
    });

    expect(pluginEvents.dispatchPluginJob).toHaveBeenCalledWith({
      pluginId: 'test.plugin',
      jobName: 'digest',
      unitId: 'scope-1',
      payload: { ok: true },
      runAt: new Date(1_700_000_000_000)
    });
  });

  it('forwards legacy general-queue outbox jobs without sending messages', async () => {
    const transport = { sendText: vi.fn() };
    const outboxQueue = {
      name: 'outbox-jobs.runtime-1',
      add: vi.fn().mockResolvedValue(undefined)
    };
    const job = {
      id: 'legacy-outbox-1',
      timestamp: 1_700_000_000_000,
      data: {
        type: 'outbox.send',
        payload: { limit: 25 }
      }
    } as never;

    await processBotJob(job, {
      transport: transport as never,
      outboxQueue: outboxQueue as never,
      flowEngine: {} as never,
      groups: {} as never,
      contacts: {} as never
    });

    expect(transport.sendText).not.toHaveBeenCalled();
    expect(outboxQueue.add).toHaveBeenCalledWith(
      OUTBOX_WAKE_JOB_NAME,
      expect.objectContaining({ reason: 'legacy-general-queue-forward' }),
      expect.objectContaining({
        jobId: 'wake:legacy:legacy-outbox-1',
        removeOnComplete: true
      })
    );
  });
});

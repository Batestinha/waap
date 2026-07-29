import { describe, expect, it, vi } from 'vitest';
import { enqueueOutboxSendIfNeeded, OUTBOX_RETRY_DELAY_MS, processBotJob } from '../../src/platform/jobs/botJobProcessor';
import { enqueuePluginJob } from '../../src/platform/jobs/queue';

describe('plugin jobs', () => {
  it('enqueuePluginJob creates plugin.job entries with dedupe keys', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const runAt = new Date(Date.now() + 60_000);

    await enqueuePluginJob(queue as never, {
      pluginId: 'test.plugin',
      jobName: 'digest',
      scopeId: 'scope-1',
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
          scopeId: 'scope-1',
          payload: { ok: true }
        }
      },
      expect.objectContaining({
        jobId: 'test%3Aplugin%3Adigest',
        delay: expect.any(Number)
      })
    );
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
          scopeId: 'scope-1',
          payload: { ok: true }
        }
      }
    } as never;

    await processBotJob(job, {
      pluginEvents: pluginEvents as never,
      transport: {} as never,
      outbox: {} as never,
      flowEngine: {} as never,
      groups: {} as never,
      contacts: {} as never
    });

    expect(pluginEvents.dispatchPluginJob).toHaveBeenCalledWith({
      pluginId: 'test.plugin',
      jobName: 'digest',
      scopeId: 'scope-1',
      payload: { ok: true },
      runAt: new Date(1_700_000_000_000)
    });
  });

  it('processes outbox sends with the provided runtime transport', async () => {
    const transport = {
      sendText: vi.fn().mockResolvedValue({ messageId: 'sent-1' })
    };
    const outbox = {
      sendPending: vi.fn(async (runtimeTransport: typeof transport, limit?: number) => {
        await runtimeTransport.sendText('owner@c.us', `limit=${limit ?? 'default'}`);
        return 1;
      })
    };
    const job = {
      data: {
        type: 'outbox.send',
        payload: { limit: 1 }
      }
    } as never;

    await processBotJob(job, {
      transport: transport as never,
      outbox: outbox as never,
      flowEngine: {} as never,
      groups: {} as never,
      contacts: {} as never
    });

    expect(outbox.sendPending).toHaveBeenCalledWith(transport, 1);
    expect(transport.sendText).toHaveBeenCalledWith('owner@c.us', 'limit=1');
  });

  it('schedules a delayed outbox retry when retryable messages remain', async () => {
    const transport = {
      sendText: vi.fn()
    };
    const outbox = {
      sendPending: vi.fn().mockResolvedValue(0),
      countSendable: vi.fn().mockResolvedValue(2)
    };
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const job = {
      data: {
        type: 'outbox.send',
        payload: { limit: 1 }
      }
    } as never;

    await processBotJob(job, {
      transport: transport as never,
      outbox: outbox as never,
      queue: queue as never,
      flowEngine: {} as never,
      groups: {} as never,
      contacts: {} as never
    });

    expect(outbox.sendPending).toHaveBeenCalledWith(transport, 1);
    expect(outbox.countSendable).toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledWith(
      'outbox.send',
      { type: 'outbox.send', payload: { limit: 1 } },
      expect.objectContaining({
        delay: OUTBOX_RETRY_DELAY_MS,
        jobId: expect.stringMatching(/^outbox\.retry%3A/)
      })
    );
  });

  it('schedules an immediate outbox continuation when the batch limit was filled', async () => {
    const outbox = {
      sendPending: vi.fn().mockResolvedValue(25),
      countSendable: vi.fn().mockResolvedValue(1)
    };
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const job = {
      data: {
        type: 'outbox.send',
        payload: {}
      }
    } as never;

    await processBotJob(job, {
      transport: {} as never,
      outbox: outbox as never,
      queue: queue as never,
      flowEngine: {} as never,
      groups: {} as never,
      contacts: {} as never
    });

    expect(outbox.sendPending).toHaveBeenCalledWith({}, 25);
    const options = queue.add.mock.calls[0]?.[2];
    expect(options).toEqual(expect.objectContaining({
      jobId: expect.stringMatching(/^outbox\.continue%3A/)
    }));
    expect(options).not.toHaveProperty('delay');
  });

  it('wakes the outbox immediately when transport readiness returns', async () => {
    const outbox = {
      countSendable: vi.fn().mockResolvedValue(2)
    };
    const queue = { add: vi.fn().mockResolvedValue(undefined) };

    await expect(enqueueOutboxSendIfNeeded(queue as never, outbox as never, {
      reason: 'transport-ready:ready-event',
      limit: 25
    })).resolves.toBe(2);

    expect(queue.add).toHaveBeenCalledWith(
      'outbox.send',
      { type: 'outbox.send', payload: { limit: 25 } },
      expect.objectContaining({
        jobId: expect.stringMatching(/^outbox\.transport-ready\.ready-event%3A/)
      })
    );
    expect(queue.add.mock.calls[0]?.[2]).not.toHaveProperty('delay');
  });

  it('does not enqueue a wakeup when no outbox rows are sendable', async () => {
    const outbox = {
      countSendable: vi.fn().mockResolvedValue(0)
    };
    const queue = { add: vi.fn().mockResolvedValue(undefined) };

    await expect(enqueueOutboxSendIfNeeded(queue as never, outbox as never, {
      reason: 'transport-ready'
    })).resolves.toBe(0);

    expect(queue.add).not.toHaveBeenCalled();
  });
});

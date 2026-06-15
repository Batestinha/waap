import { describe, expect, it, vi } from 'vitest';
import { processBotJob } from '../../src/platform/jobs/botJobProcessor';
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
      dedupeKey: 'test-plugin-digest'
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
        jobId: 'test-plugin-digest',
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
      decisionPolls: {} as never,
      decisionPollLocks: {} as never,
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
      decisionPolls: {} as never,
      decisionPollLocks: {} as never,
      groups: {} as never,
      contacts: {} as never
    });

    expect(outbox.sendPending).toHaveBeenCalledWith(transport, 1);
    expect(transport.sendText).toHaveBeenCalledWith('owner@c.us', 'limit=1');
  });
});

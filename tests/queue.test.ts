import { dispatchedJobPluginId } from '../src/platform/pluginRuntime/manager/retiredPluginAliases';
import { describe, expect, it, vi } from 'vitest';
import { enqueueJob, enqueuePluginJob, getBotQueueName, JOB_PRIORITIES, type BotJobQueue } from '../src/platform/jobs/queue';

describe('getBotQueueName', () => {
  it('scopes queue names by runtime binding id', () => {
    expect(getBotQueueName({ RUNTIME_BINDING_ID: 'bot-a' })).toBe('bot-jobs.bot-a');
    expect(getBotQueueName({ RUNTIME_BINDING_ID: 'bot-b' })).toBe('bot-jobs.bot-b');
  });

  it('sanitizes instance ids for queue names', () => {
    expect(getBotQueueName({ RUNTIME_BINDING_ID: 'team bot/a' })).toBe('bot-jobs.team.bot.a');
    expect(getBotQueueName({ RUNTIME_BINDING_ID: '   ' })).toBe('bot-jobs.default');
  });
});

describe('interactive queue priority', () => {
  it('gives human continuations priority while delayed maintenance yields', async () => {
    const add = vi.fn(async (_name: string, _data: unknown, _opts: { priority?: number }) => undefined);
    const queue = { add } as unknown as BotJobQueue;
    await enqueuePluginJob(queue, { pluginId: 'events', jobName: 'create', payload: {} });
    await enqueuePluginJob(queue, { pluginId: 'extractor', jobName: 'extract', payload: {}, delayMs: 500 });
    await enqueuePluginJob(queue, { pluginId: 'events', jobName: 'recover', payload: {}, delayMs: 500, executionClass: 'interactive' });
    await enqueueJob(queue, 'flowPrompt.reconcile', { flowPromptId: 'prompt-1' });
    await enqueueJob(queue, 'contacts.refresh', {});
    expect(add.mock.calls.map((call) => call[2].priority)).toEqual([
      JOB_PRIORITIES.interactive,
      JOB_PRIORITIES.maintenance,
      JOB_PRIORITIES.interactive,
      JOB_PRIORITIES.interactive,
      JOB_PRIORITIES.maintenance
    ]);
  });
});

it('writes current plugin IDs and can still dispatch delayed jobs with retired IDs', async () => {
  for (const [pluginId, former, jobName] of [
    ['official.integration-manager', 'official.workspace-connector', 'sync'],
    ['official.admin-assistant', 'official.moderation', 'suspension.end']
  ] as const) {
    const add = vi.fn();
    await enqueuePluginJob({ add } as unknown as BotJobQueue, { pluginId, jobName, payload: {} });
    expect(add.mock.calls[0]?.[1].payload.pluginId).toBe(pluginId);
    expect(dispatchedJobPluginId(former, jobName, id => id === pluginId)).toBe(pluginId);
  }
});

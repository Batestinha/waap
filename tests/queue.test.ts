import { describe, expect, it, vi } from 'vitest';
import { enqueueJob, enqueuePluginJob, getBotQueueName, JOB_PRIORITIES, normalizeBullMqJobId, type BotJobQueue } from '../src/platform/jobs/queue';

describe('getBotQueueName', () => {
  it('scopes queue names by runtime binding id', () => {
    expect(getBotQueueName({ RUNTIME_BINDING_ID: 'bot-a' })).toBe('bot-jobs.bot-a');
    expect(getBotQueueName({ RUNTIME_BINDING_ID: 'bot-b' })).toBe('bot-jobs.bot-b');
  });

  it('sanitizes instance ids for BullMQ queue names', () => {
    expect(getBotQueueName({ RUNTIME_BINDING_ID: 'team bot/a' })).toBe('bot-jobs.team.bot.a');
    expect(getBotQueueName({ RUNTIME_BINDING_ID: '   ' })).toBe('bot-jobs.default');
  });
});

describe('normalizeBullMqJobId', () => {
  it('escapes reserved custom job id characters without collapsing distinct keys', () => {
    expect(normalizeBullMqJobId('piwigo.gallery.finalize:batch-1:manual')).toBe('piwigo.gallery.finalize%3Abatch-1%3Amanual');
    expect(normalizeBullMqJobId('piwigo.gallery.finalize%3Abatch-1')).toBe('piwigo.gallery.finalize%253Abatch-1');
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

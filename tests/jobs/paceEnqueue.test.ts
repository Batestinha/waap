import { describe, expect, it, vi } from 'vitest';
import { createPaceEnqueue, paceJobId } from '../../src/platform/jobs/paceEnqueue';

// 12-09 agreement with the crew session: the crew commits its claim, then puts the work on the member's queue.
describe('paceEnqueue', () => {
  function fakeQueues() {
    const jobs = new Map<string, { name: string; data: unknown; opts: Record<string, unknown> }>();
    const queue = {
      getJob: vi.fn(async (id: string) => jobs.has(id) ? { getState: async () => 'delayed' } : undefined),
      add: vi.fn(async (name: string, data: unknown, opts: Record<string, unknown>) => { jobs.set(String(opts.jobId), { name, data, opts }); })
    };
    const queueFor = vi.fn(() => queue as never);
    return { jobs, queue, queueFor };
  }

  it('hashes the work key into a job id BullMQ accepts, and keeps the key in the job', async () => {
    const { jobs, queueFor } = fakeQueues();
    const now = Date.parse('2026-12-09T20:00:00Z');
    const { paceEnqueue } = createPaceEnqueue({ REDIS_URL: 'redis://127.0.0.1:1' }, { queueFor, now: () => now });
    const workKey = 'unit:official.onboarding:welcome:351900000001@lid';
    const result = await paceEnqueue({ bindingId: 'bot-b', workKey, type: 'group.capabilityCheck', payload: { chatId: 'g@g.us' },
      runAt: new Date(now + 30_000) });
    expect(result).toEqual({ jobId: paceJobId(workKey), created: true });
    expect(result.jobId).toMatch(/^crew-[0-9a-f]{40}$/u);
    expect(queueFor).toHaveBeenCalledWith('bot-b');
    expect(jobs.get(result.jobId)).toMatchObject({ name: 'group.capabilityCheck',
      data: { type: 'group.capabilityCheck', payload: { chatId: 'g@g.us' }, workKey }, opts: { delay: 30_000 } });
  });

  it('enqueues a work key once: a sweep may try again safely', async () => {
    const { queue, queueFor } = fakeQueues();
    const { paceEnqueue } = createPaceEnqueue({ REDIS_URL: 'redis://127.0.0.1:1' }, { queueFor });
    const input = { bindingId: 'bot-b', workKey: 'unit:p:k', type: 'contacts.refresh' as const, payload: {} };
    await paceEnqueue(input);
    await expect(paceEnqueue(input)).resolves.toMatchObject({ created: false, state: 'delayed' });
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(paceJobId('a:b')).not.toBe(paceJobId('a:c'));
  });
});

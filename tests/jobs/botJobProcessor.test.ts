import { describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { processBotJob } from '../../src/platform/jobs/botJobProcessor';
import type { BotJob, JobType } from '../../src/platform/jobs/jobTypes';

describe('processBotJob', () => {
  it('dispatches flow session expiration jobs through the flow engine', async () => {
    const flowEngine = {
      expireSessionIfDue: vi.fn().mockResolvedValue({ status: 'expired', flowSessionId: 'flow-session-1' })
    };

    await processBotJob({
      data: {
        type: 'flowSession.expire',
        payload: { flowSessionId: 'flow-session-1' }
      }
    } as Job<BotJob, void, JobType>, {
      flowEngine
    } as never);

    expect(flowEngine.expireSessionIfDue).toHaveBeenCalledWith('flow-session-1');
  });

  it('dispatches standalone flow prompt expiration jobs through the flow engine', async () => {
    const flowEngine = {
      expirePromptIfDue: vi.fn().mockResolvedValue({
        status: 'expired',
        flowPromptId: 'flow-prompt-1',
        noticeSent: true
      })
    };
    const transport = {};

    await processBotJob({
      data: {
        type: 'flowPrompt.expire',
        payload: { flowPromptId: 'flow-prompt-1' }
      }
    } as Job<BotJob, void, JobType>, {
      flowEngine,
      transport
    } as never);

    expect(flowEngine.expirePromptIfDue).toHaveBeenCalledWith('flow-prompt-1', transport);
  });
});

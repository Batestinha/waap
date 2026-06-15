import { describe, expect, it } from 'vitest';
import { getBotQueueName } from '../src/platform/jobs/queue';

describe('getBotQueueName', () => {
  it('scopes queue names by bot instance id', () => {
    expect(getBotQueueName({ BOT_INSTANCE_ID: 'bot-a' })).toBe('bot-jobs.bot-a');
    expect(getBotQueueName({ BOT_INSTANCE_ID: 'bot-b' })).toBe('bot-jobs.bot-b');
  });

  it('sanitizes instance ids for BullMQ queue names', () => {
    expect(getBotQueueName({ BOT_INSTANCE_ID: 'team bot/a' })).toBe('bot-jobs.team.bot.a');
    expect(getBotQueueName({ BOT_INSTANCE_ID: '   ' })).toBe('bot-jobs.default');
  });
});

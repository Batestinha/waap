import { describe, expect, it } from 'vitest';
import { getBotQueueName, normalizeBullMqJobId } from '../src/platform/jobs/queue';

describe('getBotQueueName', () => {
  it('scopes queue names by bot profile id', () => {
    expect(getBotQueueName({ BOT_PROFILE_ID: 'bot-a' })).toBe('bot-jobs.bot-a');
    expect(getBotQueueName({ BOT_PROFILE_ID: 'bot-b' })).toBe('bot-jobs.bot-b');
  });

  it('sanitizes instance ids for BullMQ queue names', () => {
    expect(getBotQueueName({ BOT_PROFILE_ID: 'team bot/a' })).toBe('bot-jobs.team.bot.a');
    expect(getBotQueueName({ BOT_PROFILE_ID: '   ' })).toBe('bot-jobs.default');
  });
});

describe('normalizeBullMqJobId', () => {
  it('escapes reserved custom job id characters without collapsing distinct keys', () => {
    expect(normalizeBullMqJobId('piwigo.gallery.finalize:batch-1:manual')).toBe('piwigo.gallery.finalize%3Abatch-1%3Amanual');
    expect(normalizeBullMqJobId('piwigo.gallery.finalize%3Abatch-1')).toBe('piwigo.gallery.finalize%253Abatch-1');
  });
});

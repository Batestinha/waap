import { describe, expect, it, vi } from 'vitest';
import { messageMentionsIdentity } from '../src/runtime/accountRuntime/botIdentityEnvelope';

describe('account runtime bot identity envelope', () => {
  it('matches a mentioned transport address only through its authoritative stable identity', async () => {
    const resolveIdentityId = vi.fn(async (wid: string) => wid === '219606660714619@lid'
      ? 'identity-bot'
      : 'identity-other');

    await expect(messageMentionsIdentity({
      message: {
        mentions: [{ wid: '219606660714619@lid', token: '@Magnelson' }]
      },
      targetIdentityId: 'identity-bot',
      resolveIdentityId
    })).resolves.toBe(true);

    expect(resolveIdentityId).toHaveBeenCalledWith('219606660714619@lid');
  });

  it('fails closed when mention identity resolution is unavailable', async () => {
    const error = new Error('identity unavailable');
    const onResolutionError = vi.fn();

    await expect(messageMentionsIdentity({
      message: {
        mentions: [{ wid: 'unknown@lid', token: '@unknown' }]
      },
      targetIdentityId: 'identity-bot',
      resolveIdentityId: vi.fn().mockRejectedValue(error),
      onResolutionError
    })).resolves.toBe(false);

    expect(onResolutionError).toHaveBeenCalledWith(error, 'unknown@lid');
  });

  it('does not resolve mention addresses until the bot stable identity is known', async () => {
    const resolveIdentityId = vi.fn();

    await expect(messageMentionsIdentity({
      message: {
        mentions: [{ wid: 'bot@c.us', token: '@bot' }]
      },
      resolveIdentityId
    })).resolves.toBe(false);

    expect(resolveIdentityId).not.toHaveBeenCalled();
  });
});

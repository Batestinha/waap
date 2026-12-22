import { PluginHandlerInterrupted } from '../src/platform/transport/transportErrors';
import { describe, expect, it, vi } from 'vitest';
import { admitInboundMessage } from '../src/runtime/accountRuntime/inboundMessageAdmission';
import type { NormalizedMessage, TransportMessageObservation } from '../src/platform/transport/transportTypes';
import type {
  AccountMessageClassification,
  AccountProcessingClaimDecision
} from '../src/platform/whatsapp/accountRouting';

describe('admitInboundMessage', () => {
  it('does not archive, claim, or operate on a transport shell rejected by classification', async () => {
    const callbacks = fixture();
    callbacks.classify.mockResolvedValue({ disposition: 'ignore', reason: 'transport-shell' });

    await expect(admitInboundMessage(callbacks)).resolves.toMatchObject({
      outcome: 'ignored',
      reason: 'transport-shell'
    });
    expect(callbacks.archive).not.toHaveBeenCalled();
    expect(callbacks.remember).not.toHaveBeenCalled();
    expect(callbacks.claim).not.toHaveBeenCalled();
    expect(callbacks.operate).not.toHaveBeenCalled();
  });

  it.each(['update', 'system'] as const)('archives %s observations without operational handling', async (kind) => {
    const callbacks = fixture(kind);
    callbacks.classify.mockResolvedValue({
      disposition: 'archive-only',
      accountId: 'account-a',
      reason: `${kind}-event`
    });

    await expect(admitInboundMessage(callbacks)).resolves.toMatchObject({
      outcome: 'archive-only',
      archived: true
    });
    expect(callbacks.archive).toHaveBeenCalledOnce();
    expect(callbacks.claim).not.toHaveBeenCalled();
    expect(callbacks.operate).not.toHaveBeenCalled();
  });

  it('persists archive-only fallback in the ledger without claiming or operating', async () => {
    const calls: string[] = [];
    const callbacks = fixture(calls);
    callbacks.classify.mockResolvedValue({ disposition: 'archive-only', accountId: 'account-a' });
    callbacks.archive.mockImplementation(async () => {
      calls.push('archive');
      return { archived: false };
    });
    callbacks.remember.mockImplementation(async () => {
      calls.push('remember');
    });

    await expect(admitInboundMessage(callbacks)).resolves.toMatchObject({
      outcome: 'archive-only',
      archived: false
    });
    expect(calls).toEqual(['archive', 'remember']);
    expect(callbacks.claim).not.toHaveBeenCalled();
    expect(callbacks.operate).not.toHaveBeenCalled();
  });

  it('archives and records the fallback before claiming and operating', async () => {
    const calls: string[] = [];
    const callbacks = fixture(calls);
    callbacks.archive.mockImplementation(async () => {
      calls.push('archive');
      return { archived: false };
    });
    callbacks.remember.mockImplementation(async () => {
      calls.push('remember');
    });
    callbacks.claim.mockImplementation(async () => {
      calls.push('claim');
      return { claimed: true, accountId: 'account-a' };
    });
    callbacks.operate.mockImplementation(async () => {
      calls.push('operate');
    });

    await expect(admitInboundMessage(callbacks)).resolves.toMatchObject({ outcome: 'processed' });
    expect(calls).toEqual(['archive', 'remember', 'claim', 'operate']);
    expect(callbacks.release).not.toHaveBeenCalled();
  });

  it('keeps the processing claim if a worker disconnects after the handler starts', async () => {
    const callbacks = fixture([]);
    callbacks.operate.mockRejectedValue(new PluginHandlerInterrupted(new Error('IPC closed')));
    await expect(admitInboundMessage(callbacks)).rejects.toBeInstanceOf(PluginHandlerInterrupted);
    expect(callbacks.release).not.toHaveBeenCalled();
  });

  it('releases the processing claim when operational handling fails', async () => {
    const calls: string[] = [];
    const callbacks = fixture(calls);
    callbacks.claim.mockImplementation(async () => {
      calls.push('claim');
      return { claimed: true, accountId: 'account-a' };
    });
    callbacks.operate.mockImplementation(async () => {
      calls.push('operate');
      throw new Error('database unavailable');
    });
    callbacks.release.mockImplementation(async () => {
      calls.push('release');
    });

    await expect(admitInboundMessage(callbacks)).rejects.toThrow('database unavailable');
    expect(calls).toEqual(['claim', 'operate', 'release']);
    expect(callbacks.release).toHaveBeenCalledWith(callbacks.observation.message, 'account-a');
  });

  it('preserves both failures when operational handling and claim release fail', async () => {
    const callbacks = fixture();
    const operationError = new Error('database unavailable');
    const releaseError = new Error('claim release unavailable');
    callbacks.operate.mockRejectedValue(operationError);
    callbacks.release.mockRejectedValue(releaseError);

    const failure = await admitInboundMessage(callbacks).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      message: 'Inbound message handling failed and its processing claim could not be released.',
      errors: [operationError, releaseError]
    });
  });

  it('does not operate after a duplicate claim', async () => {
    const callbacks = fixture();
    callbacks.claim.mockResolvedValue({
      claimed: false,
      accountId: 'account-a',
      reason: 'duplicate-account-message'
    });

    await expect(admitInboundMessage(callbacks)).resolves.toMatchObject({
      outcome: 'duplicate',
      reason: 'duplicate-account-message'
    });
    expect(callbacks.operate).not.toHaveBeenCalled();
  });

  it('durably claims but does not operate on stale content', async () => {
    const callbacks = fixture();
    callbacks.observation.message.timestamp = new Date('2026-07-31T11:44:59.999Z');

    await expect(admitInboundMessage(callbacks)).resolves.toMatchObject({
      outcome: 'archive-only',
      reason: 'stale-account-message'
    });
    expect(callbacks.archive).toHaveBeenCalledOnce();
    expect(callbacks.claim).toHaveBeenCalledOnce();
    expect(callbacks.operate).not.toHaveBeenCalled();
  });

  it('durably claims but does not operate on content identified as history', async () => {
    const callbacks = fixture();
    callbacks.observation.message.isHistoryMessage = true;

    await expect(admitInboundMessage(callbacks)).resolves.toMatchObject({
      outcome: 'archive-only',
      reason: 'history-message'
    });
    expect(callbacks.archive).toHaveBeenCalledOnce();
    expect(callbacks.claim).toHaveBeenCalledOnce();
    expect(callbacks.operate).not.toHaveBeenCalled();
  });

  it('does not claim or operate when archive persistence fails', async () => {
    const callbacks = fixture();
    callbacks.archive.mockRejectedValue(new Error('archive failed'));

    await expect(admitInboundMessage(callbacks)).rejects.toThrow('archive failed');
    expect(callbacks.claim).not.toHaveBeenCalled();
    expect(callbacks.operate).not.toHaveBeenCalled();
  });

  it('does not claim or operate when ledger fallback persistence fails', async () => {
    const callbacks = fixture();
    callbacks.archive.mockResolvedValue({ archived: false });
    callbacks.remember.mockRejectedValue(new Error('ledger failed'));

    await expect(admitInboundMessage(callbacks)).rejects.toThrow('ledger failed');
    expect(callbacks.claim).not.toHaveBeenCalled();
    expect(callbacks.operate).not.toHaveBeenCalled();
  });
});

function fixture(kindOrCalls: TransportMessageObservation['kind'] | string[] = 'content') {
  const kind = Array.isArray(kindOrCalls) ? 'content' : kindOrCalls;
  return {
    observation: observation(kind),
    receivedAt: new Date('2026-07-31T12:00:00.000Z'),
    classify: vi.fn(async (): Promise<AccountMessageClassification> => ({
      disposition: 'process-candidate',
      accountId: 'account-a'
    })),
    archive: vi.fn(async () => ({ archived: true })),
    remember: vi.fn(async () => undefined),
    claim: vi.fn(async (): Promise<AccountProcessingClaimDecision> => ({
      claimed: true,
      accountId: 'account-a'
    })),
    release: vi.fn(async () => undefined),
    operate: vi.fn(async () => undefined)
  };
}

function observation(kind: TransportMessageObservation['kind']): TransportMessageObservation {
  return {
    sourceEventId: 'source-message-1',
    kind,
    message: message()
  };
}

function message(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'chat-1@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-07-31T12:00:00.000Z'),
    type: 'chat',
    body: '/pin',
    hasMedia: false,
    context: 'group',
    links: [],
    mentions: []
  };
}

import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import { logger } from '../src/platform/logging/logger';
import { TransportRateLimitError } from '../src/platform/transport/transportErrors';
import { TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT } from '../src/platform/transport/textChunking';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../src/platform/transport/transportFileLoader';
import { WhatsappWebJsAdapter } from '../src/platform/transport/whatsappAdapter';
import { NativeGroupMutationPacer } from '../src/platform/transport/nativeGroupMutationPacer';
import { consumeTransportRateLimitObservation } from '../src/platform/transport/transportRateLimitObservation';

const fake = vi.hoisted(() => ({
  client: undefined as FakeWhatsappClient | undefined
}));

vi.mock('../src/platform/transport/clientFactory', () => ({
  createWhatsappClient: () => fake.client,
  normalizePairingPhoneNumber: (raw: string) => raw.replace(/\D/g, '')
}));

describe('WhatsappWebJsAdapter', () => {
  it('keeps contact information usable when an optional upstream profile lookup fails', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getContactByIdResult = { id: { server: 'c.us', user: '351999000101', _serialized: '351999000101@c.us' },
      number: '100000000000021', name: 'Test bot', isMyContact: true, isBlocked: false,
      getAbout: async () => { throw new Error('Removed upstream API'); }, getCommonGroups: async () => [], getProfilePicUrl: async () => undefined };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig); await adapter.start({});
    await expect(adapter.operateContact('100000000000021@lid', { kind: 'inspect' })).resolves.toMatchObject({
      name: 'Test bot', number: '351999000101', saved: true, blocked: false, about: null, commonGroups: [], unavailableFields: ['about']
    });
  });

  it('uses a verified phone identity rather than the contact LID for address-book removal', async () => {
    fake.client = new FakeWhatsappClient();
    const remove = vi.fn(async () => undefined);
    Object.assign(fake.client, { deleteAddressbookContact: remove });
    fake.client.getContactByIdResult = { id: { server: 'c.us', user: '351999000101', _serialized: '351999000101@c.us' }, number: '100000000000021' };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig); await adapter.start({});
    await adapter.operateContact('100000000000021@lid', { kind: 'remove' });
    expect(remove).toHaveBeenCalledWith('351999000101');
    fake.client.getContactByIdResult = { id: { server: 'lid', user: '100000000000021', _serialized: '100000000000021@lid' }, number: '100000000000021' };
    await expect(adapter.operateContact('100000000000021@lid', { kind: 'remove' })).rejects.toThrow('verified phone number');
    expect(remove).toHaveBeenCalledTimes(1);
  });
  it.each(['android', 'smba', 'smbi'])('gates conversation labels for account platform %s', async (platform) => {
    fake.client = new FakeWhatsappClient();
    fake.client.info.platform = platform;
    const changeLabels = vi.fn(async () => undefined);
    fake.client.getChatByIdResult = { changeLabels };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});
    await fake.client.emit('ready');
    const supported = platform !== 'android';
    expect((await adapter.getTransportStatus()).components[0]?.accountFeatures?.chatLabels).toBe(supported);
    if (supported) {
      await expect(adapter.operateChat('group@g.us', { kind: 'labels', labelIds: [] })).resolves.toEqual({ completed: true });
      expect(changeLabels).toHaveBeenCalledWith([]);
    } else {
      await expect(adapter.operateChat('group@g.us', { kind: 'labels', labelIds: [] })).rejects.toThrow('WhatsApp Business');
      expect(changeLabels).not.toHaveBeenCalled();
    }
  });
  it('delivers pairing secrets to the handler without logging them', async () => {
    fake.client = new FakeWhatsappClient();
    const onPairingCode = vi.fn();
    const log = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    try {
      const adapter = new WhatsappWebJsAdapter({} as AppConfig);
      await adapter.start({ onPairingCode });
      await fake.client.emit('code', 'PRIVATE-PAIRING-CODE');
      expect(onPairingCode).toHaveBeenCalledWith('PRIVATE-PAIRING-CODE');
      expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE-PAIRING-CODE');
    } finally {
      log.mockRestore();
    }
  });

  it.each([false, true])('reports unpin completion from the new pin state %s', async (pinned) => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = { unpin: vi.fn(async () => pinned) };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(adapter.operateChat('group@g.us', { kind: 'unpin' }))
      .resolves.toEqual({ completed: !pinned });
  });

  it.each(['linkCommunityGroup', 'unlinkCommunityGroup'] as const)(
    'refuses Baileys-owned %s mutations',
    async (methodName) => {
      const adapter = new WhatsappWebJsAdapter({} as AppConfig);

      await expect(adapter[methodName]('child@g.us', 'community@g.us')).rejects.toThrow(
        `${methodName} is owned by baileys`
      );
    }
  );

  it.each([
    ['addParticipant', 'addParticipants', (adapter: WhatsappWebJsAdapter) => adapter.addParticipant('group@g.us', 'member@c.us')],
    ['removeParticipant', 'removeParticipants', (adapter: WhatsappWebJsAdapter) => adapter.removeParticipant('group@g.us', 'member@c.us')],
    ['promoteParticipant', 'promoteParticipants', (adapter: WhatsappWebJsAdapter) => adapter.promoteParticipant('group@g.us', 'member@c.us')],
    ['demoteParticipant', 'demoteParticipants', (adapter: WhatsappWebJsAdapter) => adapter.demoteParticipant('group@g.us', 'member@c.us')]
  ] as const)('normalizes a structured Web result-row 429 for %s', async (
    method,
    webMethod,
    invoke
  ) => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      [webMethod]: vi.fn(async () => ({
        'member@c.us': { code: 429, message: 'opaque provider rejection' }
      }))
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(invoke(adapter)).rejects.toMatchObject({
      name: 'TransportRateLimitError',
      code: 'rate_overlimit',
      statusCode: 429,
      providerId: 'web',
      method,
      source: 'provider',
      outcome: 'rejected'
    } satisfies Partial<TransportRateLimitError>);
  });

  it('normalizes a structured Web exception without inspecting its message', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      removeParticipants: vi.fn(async () => {
        throw Object.assign(new Error('opaque failure'), { statusCode: 429 });
      })
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(adapter.removeParticipant('group@g.us', 'member@c.us'))
      .rejects.toBeInstanceOf(TransportRateLimitError);
  });

  it.each([
    ['removeParticipant', 'removeParticipants', (adapter: WhatsappWebJsAdapter) => adapter.removeParticipant('group@g.us', 'member@c.us')],
    ['promoteParticipant', 'promoteParticipants', (adapter: WhatsappWebJsAdapter) => adapter.promoteParticipant('group@g.us', 'member@c.us')],
    ['demoteParticipant', 'demoteParticipants', (adapter: WhatsappWebJsAdapter) => adapter.demoteParticipant('group@g.us', 'member@c.us')]
  ] as const)('rejects a non-success Web result row for %s', async (_method, webMethod, invoke) => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      [webMethod]: vi.fn(async () => ({
        'member@c.us': { code: 403, message: 'opaque provider rejection' }
      }))
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(invoke(adapter)).rejects.toThrow('status 403');
  });

  it.each([
    ['approveMembershipRequest', 'approveGroupMembershipRequests'],
    ['rejectMembershipRequest', 'rejectGroupMembershipRequests']
  ] as const)('normalizes a structured Web membership result-row 429 for %s', async (method, webMethod) => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      [webMethod]: vi.fn(async () => [{
        requesterId: 'member@c.us',
        error: 429,
        message: 'opaque provider rejection'
      }])
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(adapter[method]('group@g.us', 'member@c.us')).rejects.toMatchObject({
      name: 'TransportRateLimitError',
      code: 'rate_overlimit',
      statusCode: 429,
      providerId: 'web',
      method,
      source: 'provider',
      outcome: 'rejected'
    } satisfies Partial<TransportRateLimitError>);
  });

  it('rejects a non-rate-limit Web membership result row', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      approveGroupMembershipRequests: vi.fn(async () => [{
        requesterId: 'member@c.us',
        error: 403,
        message: 'opaque provider rejection'
      }])
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(adapter.approveMembershipRequest('group@g.us', 'member@c.us'))
      .rejects.toThrow('status 403');
  });

  it.each([
    { result: [] },
    { result: [{ requesterId: 'member@c.us', message: 'ServerStatusCodeError' }] }
  ])('rejects a Web membership result without a confirmed outcome', async ({ result }) => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      approveGroupMembershipRequests: vi.fn(async () => result)
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(adapter.approveMembershipRequest('group@g.us', 'member@c.us'))
      .rejects.toThrow(/did not return|unspecified server status/);
  });

  it('retains only definitive history denials across idle stop and expires them', async () => {
    vi.useFakeTimers();
    const client = new FakeWhatsappClient();
    fake.client = client;
    const evaluate = vi.spyOn(client.pupPage!, 'evaluate')
      .mockResolvedValueOnce({ ok: true, value: { enabled: false } })
      .mockResolvedValueOnce({ ok: true, value: { enabled: null } })
      .mockRejectedValueOnce(new Error('probe failed'));
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    try {
      await adapter.start({});
      await expect(adapter.canSendGroupHistoryBundle('disabled@g.us')).resolves.toBe(false);
      await expect(adapter.canSendGroupHistoryBundle('unknown@g.us')).resolves.toBe(false);
      await expect(adapter.canSendGroupHistoryBundle('error@g.us')).rejects.toThrow('probe failed');
      await adapter.stop();
      expect(adapter.groupHistoryWithoutWeb('disabled@g.us')).toBe(false);
      expect(adapter.groupHistoryWithoutWeb('unknown@g.us')).toBeUndefined();
      expect(adapter.groupHistoryWithoutWeb('error@g.us')).toBeUndefined();
      expect(evaluate).toHaveBeenCalledTimes(3);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect(adapter.groupHistoryWithoutWeb('disabled@g.us')).toBeUndefined();
    } finally {
      await adapter.stop();
      vi.useRealTimers();
    }
  });

  it('clears history denials when preparing an account link', async () => {
    const client = new FakeWhatsappClient();
    fake.client = client;
    vi.spyOn(client.pupPage!, 'evaluate').mockResolvedValue({ ok: true, value: { enabled: false } });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});
    await adapter.canSendGroupHistoryBundle('group@g.us');
    await adapter.stop();
    expect(adapter.groupHistoryWithoutWeb('group@g.us')).toBe(false);
    await adapter.prepareLink();
    expect(adapter.groupHistoryWithoutWeb('group@g.us')).toBeUndefined();
  });

  it('shares a history bundle without adding the participant', async () => {
    fake.client = new FakeWhatsappClient();
    const evaluate = vi.spyOn(fake.client.pupPage!, 'evaluate').mockImplementation(async (_pageFunction, ...args) => {
      const request = privateProbeRequestFromEvaluateArgs(args);
      expect(request?.input).toMatchObject({ postJoin: true });
      if (request?.probeId === 'group.historyBundle.check') return { ok: true, value: { enabled: true } };
      if (request?.probeId === 'group.historyBundle.send') {
        return {
          ok: true,
          value: {
            selectedMessageCount: 100,
            requestedParticipantWids: ['member@c.us'],
            historyReceiverCount: 1,
            nonHistoryReceiverCount: 0
          }
        };
      }
      throw new Error(`unexpected probe ${request?.probeId ?? 'none'}`);
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, {
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        policy: () => ({ quietPeriodMs: 0, jitterMs: 0 })
      })
    });
    await adapter.start({});


    await expect(adapter.sendGroupHistoryBundle('group@g.us', ['member@c.us'], { selectedMessageCount: 100 })).resolves.toEqual({
      chatId: 'group@g.us',
      providerId: 'web',
      selectedMessageCount: 100,
      requestedParticipantWids: ['member@c.us'],
      historyReceiverCount: 1,
      nonHistoryReceiverCount: 0
    });
    expect(evaluate.mock.calls.filter(([, ...probeArgs]) => (
      privateProbeRequestFromEvaluateArgs(probeArgs)?.probeId === 'group.participant.add'
    ))).toHaveLength(0);
  });

  it('records a history-bundle miss when the sender gate is off or Web cannot run it', async () => {
    fake.client = new FakeWhatsappClient();
    const evaluate = vi.spyOn(fake.client.pupPage!, 'evaluate');
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, {
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        policy: () => ({ quietPeriodMs: 0, jitterMs: 0 })
      })
    });
    await adapter.start({});
    evaluate.mockResolvedValueOnce({ ok: true, value: { enabled: false } });

    await expect(adapter.sendGroupHistoryBundle('group@g.us', ['member@c.us'], { selectedMessageCount: 100 })).resolves.toMatchObject({
      historyReceiverCount: 0,
      skippedReason: 'history-disabled'
    });
    expect(adapter.groupHistoryWithoutWeb('group@g.us')).toBeUndefined();
    expect(adapter.groupHistoryWithoutWeb('group@g.us', undefined, true)).toBe(false);

    evaluate.mockRejectedValueOnce(new Error('WhatsApp page runtime is unavailable.'));
    await expect(adapter.sendGroupHistoryBundle('fresh@g.us', ['member@c.us'], { selectedMessageCount: 100 })).resolves.toMatchObject({
      skippedReason: 'web-unavailable'
    });
    await expect(adapter.sendGroupHistoryBundle('fresh@g.us', [], { selectedMessageCount: 100 })).resolves.toMatchObject({
      skippedReason: 'no-participants'
    });

    evaluate.mockResolvedValueOnce({ ok: true, value: { enabled: true } });
    evaluate.mockRejectedValue(new TransportRateLimitError({
      providerId: 'web',
      method: 'sendGroupHistoryBundle',
      source: 'provider',
      outcome: 'rejected'
    }));
    await expect(adapter.sendGroupHistoryBundle('fresh@g.us', ['member@c.us'], { selectedMessageCount: 100 }))
      .rejects.toBeInstanceOf(TransportRateLimitError);
  });

  it('retries destroying the same Web client after teardown fails', async () => {
    const client = new FakeWhatsappClient();
    fake.client = client;
    const destroy = vi.spyOn(client, 'destroy').mockRejectedValueOnce(new Error('destroy failed'));
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});
    await expect(adapter.stop()).rejects.toThrow('destroy failed');
    await adapter.stop();
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it('returns a Web history-add result-row 429 and observes it for the platform governor', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      addParticipants: vi.fn(async () => ({
        'member@c.us': { code: 429, message: 'opaque provider rejection' }
      }))
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});
    vi.spyOn(adapter, 'canSendGroupHistoryBundle').mockResolvedValue(true);

    const result = await adapter.addParticipantsWithHistory('group@g.us', ['member@c.us'], {
      selectedMessageCount: 25
    });
    expect(result).toMatchObject({
      participants: [{ participantWid: 'member@c.us', code: 429, historyRequested: false }]
    });
    expect(consumeTransportRateLimitObservation(result)).toMatchObject({
      providerId: 'web',
      method: 'addParticipantsWithHistory',
      outcome: 'rejected'
    });
  });

  it('stops a mixed history add at the first 429 and sends no history', async () => {
    const addParticipants = vi.fn(async (participantWids: string[]) => {
      const participantWid = participantWids[0]!;
      return {
        [participantWid]: participantWid === 'added@c.us'
          ? { code: 200 }
          : { code: 429, message: 'opaque provider rejection' }
      };
    });
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = { addParticipants };
    const probeEvaluate = vi.spyOn(fake.client.pupPage!, 'evaluate');
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, {
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        policy: () => ({ quietPeriodMs: 0, jitterMs: 0 })
      })
    });
    await adapter.start({});
    vi.spyOn(adapter, 'canSendGroupHistoryBundle').mockResolvedValue(true);

    const result = await adapter.addParticipantsWithHistory(
      'group@g.us',
      ['added@c.us', 'throttled@c.us', 'unattempted@c.us'],
      { selectedMessageCount: 25 }
    );

    expect(result.participants).toEqual([
      expect.objectContaining({ participantWid: 'added@c.us', code: 200, historyRequested: false }),
      expect.objectContaining({ participantWid: 'throttled@c.us', code: 429, historyRequested: false }),
      expect.objectContaining({ participantWid: 'unattempted@c.us', historyRequested: false })
    ]);
    expect(addParticipants).toHaveBeenCalledTimes(2);
    expect(probeEvaluate.mock.calls.filter(([, ...args]) => (
      privateProbeRequestFromEvaluateArgs(args)?.probeId === 'group.historyBundle.send'
    ))).toHaveLength(0);
    expect(consumeTransportRateLimitObservation(result)).toMatchObject({
      providerId: 'web',
      method: 'addParticipantsWithHistory',
      outcome: 'rejected'
    });
  });

  it('paces the history native action after the participant native mutation', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      participants: [{ id: { _serialized: 'member@c.us' } }],
      addParticipants: vi.fn(async () => ({
        'member@c.us': { code: 200 }
      }))
    };
    fake.client.pupPage = {
      evaluate: async <T>(_pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]) => {
        const request = privateProbeRequestFromEvaluateArgs(args);
        return {
          ok: true,
          value: request?.mode === 'detect'
            ? { status: 'available' }
            : request?.probeId === 'group.participant.add'
              ? {
                  participantWid: 'member@c.us',
                  code: 200,
                  isInviteV4Sent: false
                }
            : {
                selectedMessageCount: 25,
                requestedParticipantWids: ['member@c.us'],
                historyReceiverCount: 1,
                nonHistoryReceiverCount: 0
              }
        } as T;
      }
    };
    let nowMs = 10_000;
    const sleep = vi.fn(async (milliseconds: number) => {
      nowMs += milliseconds;
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, {
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        now: () => nowMs,
        policy: () => ({ quietPeriodMs: 2_000, jitterMs: 500 }),
        random: () => 0.5,
        sleep
      })
    });
    await adapter.start({});
    vi.spyOn(adapter, 'canSendGroupHistoryBundle').mockResolvedValue(true);

    await expect(adapter.addParticipantsWithHistory('group@g.us', ['member@c.us'], {
      selectedMessageCount: 25
    })).resolves.toMatchObject({
      participants: [{ participantWid: 'member@c.us', code: 200, historyRequested: true }]
    });
    expect(sleep).toHaveBeenCalledWith(2_250, expect.any(AbortSignal));
  });

  it('paces a privacy invitation as a separate structured native mutation', async () => {
    fake.client = new FakeWhatsappClient();
    const executedProbeIds: string[] = [];
    fake.client.pupPage = {
      evaluate: async <T>(_pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]) => {
        const request = privateProbeRequestFromEvaluateArgs(args);
        if (request?.mode === 'execute' && request.probeId) {
          executedProbeIds.push(request.probeId);
        }
        if (request?.probeId === 'group.participant.add') {
          return {
            ok: true,
            value: {
              participantWid: 'private@c.us',
              code: 403,
              isInviteV4Sent: false,
              inviteV4: { code: 'invite-code', expiration: 1_800_000_000 }
            }
          } as T;
        }
        if (request?.probeId === 'group.participant.inviteV4.send') {
          return { ok: true, value: true } as T;
        }
        throw new Error(`unexpected probe ${String(request?.probeId)}`);
      }
    };
    let nowMs = 10_000;
    const sleep = vi.fn(async (milliseconds: number) => {
      nowMs += milliseconds;
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, {
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        now: () => nowMs,
        policy: () => ({ quietPeriodMs: 2_000, jitterMs: 500 }),
        random: () => 0.5,
        sleep
      })
    });
    await adapter.start({});
    vi.spyOn(adapter, 'canSendGroupHistoryBundle').mockResolvedValue(true);

    await expect(adapter.addParticipantsWithHistory('group@g.us', ['private@c.us'], {
      selectedMessageCount: 25
    })).resolves.toMatchObject({
      participants: [{
        participantWid: 'private@c.us',
        code: 403,
        isInviteV4Sent: true,
        historyRequested: false
      }]
    });
    expect(executedProbeIds).toEqual([
      'group.participant.add',
      'group.participant.inviteV4.send'
    ]);
    expect(sleep).toHaveBeenCalledWith(2_250, expect.any(AbortSignal));
  });

  it('preserves a history-action 429 as an observed partial result without replaying the add', async () => {
    const addParticipants = vi.fn(async () => ({ 'member@c.us': { code: 200 } }));
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      participants: [{ id: { _serialized: 'member@c.us' } }],
      addParticipants
    };
    fake.client.pupPage = {
      evaluate: async <T>(_pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]) => {
        const request = privateProbeRequestFromEvaluateArgs(args);
        if (request?.probeId === 'group.participant.add') {
          return {
            ok: true,
            value: {
              participantWid: 'member@c.us',
              code: 200,
              isInviteV4Sent: false
            }
          } as T;
        }
        return {
          ok: false,
          error: {
            name: 'ServerStatusCodeError',
            message: 'opaque',
            string: 'opaque',
            statusCode: 429
          }
        } as T;
      }
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, {
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        policy: () => ({ quietPeriodMs: 0, jitterMs: 0 })
      })
    });
    await adapter.start({});
    vi.spyOn(adapter, 'canSendGroupHistoryBundle').mockResolvedValue(true);

    const result = await adapter.addParticipantsWithHistory('group@g.us', ['member@c.us'], {
      selectedMessageCount: 25
    });
    expect(result).toMatchObject({
      participants: [{ participantWid: 'member@c.us', code: 200, historyRequested: false }]
    });
    expect(consumeTransportRateLimitObservation(result)).toMatchObject({
      providerId: 'web',
      method: 'addParticipantsWithHistory',
      outcome: 'unknown'
    });
    expect(addParticipants).not.toHaveBeenCalled();
  });

  it('preserves prior rows when a later single-target add throws 429', async () => {
    const addParticipants = vi.fn(async (participantWids: string[]) => {
      const participantWid = participantWids[0]!;
      if (participantWid === 'throttled@c.us') {
        throw Object.assign(new Error('opaque provider rejection'), { statusCode: 429 });
      }
      return { [participantWid]: { code: 200 } };
    });
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = { addParticipants };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, {
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        policy: () => ({ quietPeriodMs: 0, jitterMs: 0 })
      })
    });
    await adapter.start({});
    vi.spyOn(adapter, 'canSendGroupHistoryBundle').mockResolvedValue(true);

    const result = await adapter.addParticipantsWithHistory(
      'group@g.us',
      ['added@c.us', 'throttled@c.us', 'unattempted@c.us'],
      { selectedMessageCount: 25 }
    );

    expect(result.participants).toEqual([
      expect.objectContaining({ participantWid: 'added@c.us', code: 200, historyRequested: false }),
      expect.objectContaining({ participantWid: 'throttled@c.us', code: 429, historyRequested: false }),
      expect.objectContaining({ participantWid: 'unattempted@c.us', historyRequested: false })
    ]);
    expect(addParticipants).toHaveBeenCalledTimes(2);
    expect(consumeTransportRateLimitObservation(result)).toMatchObject({ outcome: 'unknown' });
  });

  it('forwards outgoing self messages from message_create', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    await fake.client.emit('message_create', rawMessage({
      id: 'self-message-1',
      from: 'owner@c.us',
      to: 'owner@c.us',
      fromMe: true,
      body: '1'
    }));

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sourceEventId: 'true_owner@c.us_self-message-1',
      kind: 'content',
      message: expect.objectContaining({
        id: 'true_owner@c.us_self-message-1',
        chatId: 'owner@c.us',
        senderWid: 'owner@c.us',
        fromMe: true,
        body: '1',
        context: 'private'
      })
    }));
  });

  it('emits pairing codes to runtime status handlers', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onPairingCode = vi.fn();

    await adapter.start({ onPairingCode });
    await fake.client.emit('code', 'ABCD1234');

    expect(onPairingCode).toHaveBeenCalledWith('ABCD1234');
  });

  it('emits QR codes to runtime status handlers', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onQrCode = vi.fn();

    await adapter.start({ onQrCode });
    await fake.client.emit('qr', 'qr-session-value');

    expect(onQrCode).toHaveBeenCalledWith(expect.objectContaining({
      value: 'qr-session-value',
      receivedAt: expect.any(String),
      matrix: expect.arrayContaining([expect.stringMatching(/^[01]+$/)])
    }));
  });

  it('keeps group notification authors out of affected participants for admin adds', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onParticipantChange = vi.fn();

    await adapter.start({ onParticipantChange });
    await fake.client.emit('group_join', {
      id: {
        remote: 'group@g.us',
        participant: 'new-member@lid',
        _serialized: 'false_group@g.us_add-new-member_admin@lid'
      },
      chatId: 'group@g.us',
      type: 'add',
      author: 'admin@lid',
      recipientIds: ['new-member@lid'],
      timestamp: 1781059700
    });

    expect(onParticipantChange).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      action: 'add',
      actorWid: 'admin@lid',
      affectedWids: ['new-member@lid']
    }));
  });

  it('uses membership request author as the affected requester when recipients are empty', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onParticipantChange = vi.fn();

    await adapter.start({ onParticipantChange });
    await fake.client.emit('group_membership_request', {
      id: {
        remote: 'group@g.us',
        participant: 'requester@c.us',
        _serialized: 'false_group@g.us_membership-request_requester@c.us'
      },
      chatId: 'group@g.us',
      type: 'created_membership_requests',
      author: 'requester@c.us',
      recipientIds: [],
      timestamp: 1781059700
    });

    expect(onParticipantChange).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      action: 'membership_request',
      actorWid: 'requester@c.us',
      affectedWids: ['requester@c.us']
    }));
  });

  it('does not request a pairing code automatically after WhatsApp startup', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({
      WA_LINK_METHOD: 'pairing_code',
      WA_PAIRING_PHONE_NUMBER: '+351 912 345 678',
      WA_PAIRING_CODE_SHOW_NOTIFICATION: false,
      WA_PAIRING_CODE_INTERVAL_MS: 60000
    } as AppConfig);
    const onPairingCode = vi.fn();

    await adapter.start({ onPairingCode });

    expect(fake.client.pairingCodeProbeCalls).toEqual([]);
    expect(onPairingCode).not.toHaveBeenCalled();
  });

  it('requests a configured pairing code through the readiness-aware page probe', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({
      WA_LINK_METHOD: 'qr',
      WA_PAIRING_PHONE_NUMBER: '+351 912 345 678',
      WA_PAIRING_CODE_SHOW_NOTIFICATION: false,
      WA_PAIRING_CODE_INTERVAL_MS: 60000
    } as AppConfig);
    const onPairingCode = vi.fn();

    await adapter.start({ onPairingCode });
    await expect(adapter.requestPairingCode()).resolves.toMatchObject({
      code: 'ABCD1234',
      upstreamAccepted: true,
      acceptanceSource: 'whatsapp-web.js:session.pairingCode.request'
    });

    expect(fake.client.pairingCodeProbeCalls).toEqual([
      expect.objectContaining({
        phoneNumber: '351912345678',
        showNotification: false
      })
    ]);
    expect(onPairingCode).toHaveBeenCalledWith('ABCD1234');
  });

  it('waits for Chromium to create its page before requesting a pairing code', async () => {
    vi.useFakeTimers();
    fake.client = new FakeWhatsappClient();
    const page = fake.client.pupPage;
    fake.client.pupPage = undefined;
    const adapter = new WhatsappWebJsAdapter({ WA_PAIRING_PHONE_NUMBER: '+351 912 345 678' } as AppConfig);
    try {
      await adapter.start({});
      const request = adapter.requestPairingCode();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fake.client.pairingCodeProbeCalls).toHaveLength(0);
      fake.client.pupPage = page;
      await vi.advanceTimersByTimeAsync(100);
      await expect(request).resolves.toMatchObject({ code: 'ABCD1234' });
      expect(fake.client.pairingCodeProbeCalls).toHaveLength(1);
    } finally {
      await adapter.stop();
      vi.useRealTimers();
    }
  });

  it('reports and rejects pairing code request failures', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pairingCodeProbeResults.push(new Error('pairing unavailable'));
    const adapter = new WhatsappWebJsAdapter({
      WA_LINK_METHOD: 'pairing_code',
      WA_PAIRING_PHONE_NUMBER: '+351 912 345 678',
      WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
      WA_PAIRING_CODE_INTERVAL_MS: 180000
    } as AppConfig);
    const onPairingCodeError = vi.fn();
    const loggerWarn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    try {
      await adapter.start({ onPairingCodeError });
      await expect(adapter.requestPairingCode()).rejects.toThrow('pairing unavailable');

      expect(onPairingCodeError).toHaveBeenCalledWith('pairing unavailable');
      expect(loggerWarn).toHaveBeenCalledWith(
        { error: expect.objectContaining({ message: 'pairing unavailable' }) },
        'WhatsApp pairing code request failed'
      );
    } finally {
      loggerWarn.mockRestore();
    }
  });

  it('emits redacted raw transport diagnostics when enabled', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pairingCodeProbeResults.push(Object.assign(
      new Error('pairing unavailable for +351 912 345 678 and user@c.us'),
      {
        body: 'private message body',
        type: {
          value: {
            text: 'rate-overlimit',
            code: 429
          }
        }
      }
    ));
    const adapter = new WhatsappWebJsAdapter({
      WA_LINK_METHOD: 'pairing_code',
      WA_PAIRING_PHONE_NUMBER: '+351 912 345 678',
      WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
      WA_PAIRING_CODE_INTERVAL_MS: 180000,
      WA_TRANSPORT_RAW_ERROR_LOG: 'redacted',
      WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000
    } as AppConfig);
    const onPairingCodeError = vi.fn();
    const loggerWarn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    try {
      await adapter.start({ onPairingCodeError });
      await expect(adapter.requestPairingCode()).rejects.toThrow('pairing unavailable');

      const rawCall = loggerWarn.mock.calls.find(([context, message]) =>
        message === 'WhatsApp transport raw error' &&
        (context as { context?: { value?: { source?: string } } }).context?.value?.source === 'private-probe'
      );
      expect(rawCall).toBeTruthy();
      expect(rawCall?.[0]).toMatchObject({
        transport: 'whatsapp-web.js',
        operation: 'session.pairingCode.request',
        rawError: {
          truncated: false,
          value: {
            message: 'pairing unavailable for [number] and [wid]',
            body: '[redacted]',
            type: {
              value: {
                text: 'rate-overlimit',
                code: 429
              }
            }
          }
        },
        context: {
          truncated: false,
          value: {
            phoneNumber: '[number]',
            source: 'private-probe'
          }
        }
      });
      expect(JSON.stringify(rawCall?.[0])).not.toContain('private message body');
      expect(JSON.stringify(rawCall?.[0])).not.toContain('user@c.us');
    } finally {
      loggerWarn.mockRestore();
    }
  });

  it('reports serialized page-side pairing rate limits', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pupPage = {
      evaluate: async <T>() => ({
        ok: false,
        error: {
          typeText: 'rate-overlimit',
          typeCode: 429
        }
      } as T)
    };
    const adapter = new WhatsappWebJsAdapter({
      WA_LINK_METHOD: 'pairing_code',
      WA_PAIRING_PHONE_NUMBER: '+351 912 345 678',
      WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
      WA_PAIRING_CODE_INTERVAL_MS: 180000
    } as AppConfig);
    const onPairingCodeError = vi.fn();
    const loggerWarn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    try {
      await adapter.start({ onPairingCodeError });
      await expect(adapter.requestPairingCode()).rejects.toThrow(
        'WhatsApp rejected pairing code request: rate-overlimit (429). Wait before trying again.'
      );

      expect(onPairingCodeError).toHaveBeenCalledWith(
        'WhatsApp rejected pairing code request: rate-overlimit (429). Wait before trying again.'
      );
    } finally {
      loggerWarn.mockRestore();
    }
  });

  it('does not make repeated pairing code requests inside the WhatsApp cooldown window', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({
      WA_LINK_METHOD: 'pairing_code',
      WA_PAIRING_PHONE_NUMBER: '+351 912 345 678',
      WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
      WA_PAIRING_CODE_INTERVAL_MS: 180000
    } as AppConfig);
    const onPairingCodeError = vi.fn();

    await adapter.start({ onPairingCodeError });
    await adapter.requestPairingCode();
    await expect(adapter.requestPairingCode()).rejects.toThrow('Wait');

    expect(fake.client.pairingCodeProbeCalls).toHaveLength(1);
    expect(onPairingCodeError).toHaveBeenCalledWith(expect.stringContaining('Wait'));
  });

  it('retries pairing code requests after a transient page context replacement', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pairingCodeProbeResults.push(
      new Error('Execution context was destroyed, most likely because of a navigation.'),
      'ABCD1234'
    );
    const adapter = new WhatsappWebJsAdapter({
      WA_PAIRING_PHONE_NUMBER: '+351 912 345 678'
    } as AppConfig);

    await adapter.start({});
    await expect(adapter.requestPairingCode()).resolves.toMatchObject({
      code: 'ABCD1234',
      acceptanceSource: 'whatsapp-web.js:session.pairingCode.request'
    });

    expect(fake.client.pairingCodeProbeCalls).toHaveLength(2);
  });

  it('allows a new request immediately after a local page readiness failure', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pairingCodeProbeResults.push(
      new Error('WhatsApp pairing API did not become ready within 30 seconds.'),
      'ABCD1234'
    );
    const adapter = new WhatsappWebJsAdapter({
      WA_PAIRING_PHONE_NUMBER: '+351 912 345 678'
    } as AppConfig);

    await adapter.start({});
    await expect(adapter.requestPairingCode()).rejects.toThrow('did not become ready');
    await expect(adapter.requestPairingCode()).resolves.toMatchObject({ code: 'ABCD1234' });

    expect(fake.client.pairingCodeProbeCalls).toHaveLength(2);
  });

  it('logs out the WhatsApp client when unpairing', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await adapter.unpair();

    expect(fake.client.logoutCalls).toBe(1);
    expect(fake.client.removeAllListenersCalls).toBe(1);
  });

  it('clears Web client listeners and requests garbage collection when stopped', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const gc = vi.fn();
    const previousGc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
    Object.defineProperty(globalThis, 'gc', {
      configurable: true,
      value: gc
    });

    try {
      await adapter.start({});
      await adapter.stop();

      expect(fake.client.destroyCalls).toBe(1);
      expect(fake.client.removeAllListenersCalls).toBe(1);
      expect(fake.client.listeners.size).toBe(0);
      expect(gc).toHaveBeenCalledTimes(2);
    } finally {
      if (previousGc) {
        Object.defineProperty(globalThis, 'gc', {
          configurable: true,
          value: previousGc
        });
      } else {
        delete (globalThis as typeof globalThis & { gc?: () => void }).gc;
      }
    }
  });

  it('removes stale Chromium profile locks and retries local auth startup once', async () => {
    const authDir = await mkdtemp(join(tmpdir(), 'wa-auth-'));
    const profileDir = join(authDir, 'session-retry-bot');
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, 'SingletonLock'), 'stale');
    await writeFile(join(profileDir, 'SingletonSocket'), 'stale');
    const firstClient = new FakeWhatsappClient();
    firstClient.initializeError = new Error(
      'The profile appears to be in use by another Chromium process. Chromium has locked the profile.'
    );
    const secondClient = new FakeWhatsappClient();
    const createClient = vi.fn()
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(secondClient);
    const adapter = new WhatsappWebJsAdapter({
      WA_AUTH_STRATEGY: 'local',
      WA_LOCAL_AUTH_PATH: authDir,
      WHATSAPP_SESSION_ID: 'retry-bot',
      WHATSAPP_ACCOUNT_ID: 'retry-bot'
    } as AppConfig, { createClient });

    await adapter.start({});

    await expect(readdir(profileDir)).resolves.not.toContain('SingletonLock');
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(firstClient.destroyCalls).toBe(1);
    expect(secondClient.initializeCalls).toBe(1);
  });

  it('times out Web startup, cleans the owned client, fences late completion, and allows retry', async () => {
    vi.useFakeTimers();
    let releaseFirstInitialization!: () => void;
    const firstInitialization = new Promise<void>((resolve) => {
      releaseFirstInitialization = resolve;
    });
    let releaseFirstDestroy!: () => void;
    const firstDestroy = new Promise<void>((resolve) => {
      releaseFirstDestroy = resolve;
    });
    const firstClient = new FakeWhatsappClient();
    firstClient.info.wid._serialized = 'stale@c.us';
    firstClient.initializeGate = firstInitialization;
    firstClient.destroyGate = firstDestroy;
    const secondClient = new FakeWhatsappClient();
    secondClient.info.wid._serialized = 'retry@c.us';
    const createClient = vi.fn()
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(secondClient);
    const onReady = vi.fn();
    const adapter = new WhatsappWebJsAdapter({
      WA_WEB_FEATURE_START_TIMEOUT_MS: 10_000
    } as AppConfig, { createClient });

    try {
      const firstStart = adapter.start({ onReady });
      const firstStartRejection = expect(firstStart).rejects.toMatchObject({
        name: 'TransportProviderUnavailableError',
        providerId: 'web',
        message: 'WhatsApp Web feature provider startup timed out after 10000ms.'
      });
      await vi.advanceTimersByTimeAsync(10_000);

      await firstStartRejection;
      expect(firstClient.removeAllListenersCalls).toBeGreaterThanOrEqual(1);
      expect(firstClient.destroyCalls).toBeGreaterThanOrEqual(1);
      expect(firstClient.listeners.size).toBe(0);

      await expect(adapter.start({ onReady })).resolves.toBeUndefined();
      await expect(adapter.getCurrentBotWid()).resolves.toBe('retry@c.us');
      expect(createClient).toHaveBeenCalledTimes(2);

      releaseFirstInitialization();
      await Promise.resolve();
      await Promise.resolve();
      await firstClient.emit('ready');

      expect(onReady).not.toHaveBeenCalled();
      await expect(adapter.getCurrentBotWid()).resolves.toBe('retry@c.us');
    } finally {
      releaseFirstInitialization();
      releaseFirstDestroy();
      await adapter.stop();
      vi.useRealTimers();
    }
  });

  it('contains synchronous client-destroy failures during timed-out startup cleanup', async () => {
    vi.useFakeTimers();
    let releaseFirstInitialization!: () => void;
    const firstInitialization = new Promise<void>((resolve) => {
      releaseFirstInitialization = resolve;
    });
    const firstClient = new FakeWhatsappClient();
    firstClient.initializeGate = firstInitialization;
    const synchronousDestroy = vi.fn((): Promise<void> => {
      throw new Error('synchronous destroy failure');
    });
    firstClient.destroy = synchronousDestroy;
    const secondClient = new FakeWhatsappClient();
    const createClient = vi.fn()
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(secondClient);
    const adapter = new WhatsappWebJsAdapter({
      WA_WEB_FEATURE_START_TIMEOUT_MS: 10_000
    } as AppConfig, { createClient });

    try {
      const firstStart = adapter.start({});
      const firstStartRejection = expect(firstStart).rejects.toMatchObject({
        name: 'TransportProviderUnavailableError',
        providerId: 'web'
      });
      await vi.advanceTimersByTimeAsync(10_000);

      await firstStartRejection;
      await Promise.resolve();
      await Promise.resolve();
      expect(synchronousDestroy).toHaveBeenCalled();
      await expect(adapter.start({})).resolves.toBeUndefined();
    } finally {
      releaseFirstInitialization();
      await Promise.resolve();
      await Promise.resolve();
      await adapter.stop();
      vi.useRealTimers();
    }
  });

  it('normalizes outgoing self messages as sent by the current WhatsApp session', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    await fake.client.emit('message_create', rawMessage({
      id: 'self-message-1',
      from: 'owner-device@lid',
      to: 'owner@c.us',
      fromMe: true,
      body: '/help'
    }));

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sourceEventId: 'true_owner@c.us_self-message-1',
      kind: 'content',
      message: expect.objectContaining({
        id: 'true_owner@c.us_self-message-1',
        chatId: 'owner@c.us',
        senderWid: 'owner@c.us',
        fromMe: true,
        body: '/help',
        context: 'private'
      })
    }));
  });

  it('does not forward non-self message_create events', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    await fake.client.emit('message_create', rawMessage({
      id: 'incoming-created-1',
      from: 'user@c.us',
      to: 'owner@c.us',
      fromMe: false,
      body: 'hello'
    }));

    expect(onMessage).not.toHaveBeenCalled();
  });

  it('keeps forwarding normal inbound message events', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    await fake.client.emit('message', rawMessage({
      id: 'incoming-message-1',
      from: 'user@c.us',
      to: 'owner@c.us',
      fromMe: false,
      body: '/help'
    }));

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sourceEventId: 'false_user@c.us_incoming-message-1',
      kind: 'content',
      message: expect.objectContaining({
        id: 'false_user@c.us_incoming-message-1',
        chatId: 'user@c.us',
        senderWid: 'user@c.us',
        fromMe: false,
        body: '/help'
      })
    }));
  });

  it('does not forward duplicate message ids twice', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    const duplicate = rawMessage({
      id: 'duplicate-message-1',
      from: 'user@c.us',
      to: 'owner@c.us',
      fromMe: false,
      body: 'hello'
    });
    await fake.client.emit('message', duplicate);
    await fake.client.emit('message', duplicate);

    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('does not forward duplicate outgoing self message ids twice', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    const duplicate = rawMessage({
      id: 'duplicate-self-message-1',
      from: 'owner@c.us',
      to: 'group@g.us',
      fromMe: true,
      body: 'hello'
    });
    await fake.client.emit('message_create', duplicate);
    await fake.client.emit('message_create', duplicate);

    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('logs message event handler failures without rejecting the event', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const error = new Error('handler failed for 351911111111@c.us');
    const loggerError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    try {
      await adapter.start({ onMessage: vi.fn().mockRejectedValue(error) });

      await expect(fake.client.emit('message', rawMessage({
        id: 'incoming-message-2',
        from: 'user@c.us',
        to: 'owner@c.us',
        fromMe: false,
        body: '/help'
      }))).resolves.toBeUndefined();

      expect(loggerError).toHaveBeenCalledWith(
        { event: 'message', errorName: 'Error', detail: 'handler failed for [wid]', stack: expect.stringContaining('whatsappAdapter.test.ts') },
        'WhatsApp event handler failed'
      );
    } finally {
      loggerError.mockRestore();
    }
  });

  it('describes non-Error handler failures instead of logging them as {}', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const loggerError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      await adapter.start({ onMessage: vi.fn().mockRejectedValue({ code: 'NO_WID', chat: '120363000000000001@g.us' }) });
      await fake.client.emit('message', rawMessage({ id: 'incoming-message-3', from: 'user@c.us', to: 'owner@c.us', fromMe: false, body: '/help' }));
      expect(loggerError).toHaveBeenCalledWith(
        { event: 'message', errorName: 'object', detail: '{"code":"NO_WID","chat":"[wid]"}' },
        'WhatsApp event handler failed'
      );
    } finally {
      loggerError.mockRestore();
    }
  });

  it('never throws while describing a failure that cannot be serialized', async () => {
    const loggerError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const circular = Object.create(null) as Record<string, unknown>;
    circular.self = circular;
    const hostile = { get message(): string { throw new Error('getter'); } };
    try {
      for (const [id, failure] of [['incoming-message-4', circular], ['incoming-message-5', hostile]] as const) {
        fake.client = new FakeWhatsappClient();
        const adapter = new WhatsappWebJsAdapter({} as AppConfig);
        await adapter.start({ onMessage: vi.fn().mockRejectedValue(failure) });
        await expect(fake.client.emit('message', rawMessage({ id, from: 'user@c.us', to: 'owner@c.us', fromMe: false, body: '/help' })))
          .resolves.toBeUndefined();
      }
      expect(loggerError).toHaveBeenCalledWith({ event: 'message', errorName: 'object', detail: 'unserializable object' }, 'WhatsApp event handler failed');
      expect(loggerError).toHaveBeenCalledWith({ event: 'message', errorName: 'unknown', detail: '' }, 'WhatsApp event handler failed');
    } finally {
      loggerError.mockRestore();
    }
  });

  it('requests chat history sync through the WhatsApp client', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.syncHistoryResult = true;
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.syncChatHistory('group@g.us')).resolves.toBe(true);
    expect(fake.client.syncHistoryCalls).toEqual(['group@g.us']);
  });

  it('reads poll votes through group message id aliases', async () => {
    fake.client = new FakeWhatsappClient();
    const storedPollId = 'true_group@g.us_3EB0POLL_sender:25@lid';
    const webPollId = 'true_group@g.us_3EB0POLL_sender@lid';
    fake.client.pollVotesByMessageId.set(webPollId, [
      {
        voter: 'voter@lid',
        selectedOptions: [{ localId: 0, name: '1) Going' }],
        interractedAtTs: 1784233166156,
        parentMessage: {
          id: {
            _serialized: webPollId,
            remote: { _serialized: 'group@g.us' }
          },
          fromMe: true,
          author: 'sender@lid'
        }
      }
    ]);
    const evaluate = vi.fn();
    fake.client.pupPage = {
      evaluate: async <T>(): Promise<T> => {
        evaluate();
        return { ok: true, value: { pollFound: false, votes: [] } } as T;
      }
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.getPollVotes(storedPollId)).resolves.toEqual({
      pollWaMsgId: storedPollId,
      coverage: 'complete',
      source: 'whatsapp-web.js',
      votes: [
        expect.objectContaining({
          pollWaMsgId: webPollId,
          pollChatId: 'group@g.us',
          voterWid: 'voter@lid',
          selectedOptionNames: ['1) Going'],
          selectedOptionNumbers: [1]
        })
      ]
    });
    expect(fake.client.pollVoteCalls).toEqual([
      storedPollId,
      webPollId,
      'true_group@g.us_3EB0POLL'
    ]);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('fails closed instead of presenting current Web votes as historical coverage', async () => {
    fake.client = new FakeWhatsappClient();
    const pollWaMsgId = 'true_group@g.us_3EB0POLL_sender@lid';
    fake.client.pollVotesByMessageId.set(pollWaMsgId, [{ voter: 'member@lid' }]);
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.getPollVotes(pollWaMsgId, {
      asOf: new Date('2026-08-01T12:00:00.000Z')
    })).resolves.toEqual({
      pollWaMsgId,
      coverage: 'incomplete',
      source: 'whatsapp-web.js',
      votes: [],
      reason: 'historical_poll_readback_unsupported'
    });
    expect(fake.client.pollVoteCalls).toEqual([]);
  });

  it('uses the private poll probe only after public Web readback is empty', async () => {
    fake.client = new FakeWhatsappClient();
    const storedPollId = 'true_group@g.us_3EB0PRIVATE_sender:25@lid';
    const evaluate = vi.fn();
    fake.client.pupPage = {
      evaluate: async <T>(): Promise<T> => {
        evaluate([...fake.client!.pollVoteCalls]);
        return {
          ok: true,
          value: {
            pollFound: true,
            votes: [{
              pollWaMsgId: storedPollId,
              pollChatId: 'group@g.us',
              voterWid: 'voter@lid',
              selectedOptions: [{ id: '1', name: '2) Maybe', number: 2 }],
              selectedOptionIds: ['1'],
              selectedOptionNames: ['2) Maybe'],
              selectedOptionNumbers: [2]
            }]
          }
        } as T;
      }
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.getPollVotes(storedPollId)).resolves.toEqual({
      pollWaMsgId: storedPollId,
      coverage: 'complete',
      source: 'whatsapp-web.js-private-probe',
      votes: [
        expect.objectContaining({
          voterWid: 'voter@lid',
          selectedOptionNames: ['2) Maybe'],
          selectedOptionNumbers: [2]
        })
      ]
    });
    expect(fake.client.pollVoteCalls.length).toBeGreaterThan(0);
    expect(evaluate).toHaveBeenCalledWith([...fake.client.pollVoteCalls]);
  });

  it('falls back to peer data history sync when the client wrapper does not start sync', async () => {
    fake.client = new FakeWhatsappClient();
    const evaluate = vi.fn();
    fake.client.pupPage = {
      evaluate: async <T>(pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T> => {
        evaluate(pageFunction, ...args);
        return { ok: true, value: true } as T;
      }
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.syncChatHistory('group@g.us')).resolves.toBe(true);
    expect(fake.client.syncHistoryCalls).toEqual(['group@g.us']);
    expect(evaluate).toHaveBeenCalledWith(expect.any(Function), expect.any(String), {
      probeId: 'chat.historySync.request',
      mode: 'execute',
      input: { chatId: 'group@g.us' }
    });
  });

  it('prepares chat history by syncing without replaying native history bundles', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.syncHistoryResult = true;
    const evaluate = vi.fn();
    fake.client.pupPage = {
      evaluate: async <T>(): Promise<T> => {
        evaluate();
        return { ok: true, value: null } as T;
      }
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.prepareChatHistoryForArchive('group@g.us', { syncWaitMs: 0 })).resolves.toEqual({
      chatId: 'group@g.us',
      historySync: { requested: true, started: true }
    });

    expect(fake.client.syncHistoryCalls).toEqual(['group@g.us']);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('marks the client ready from client info when the ready event is missed', async () => {
    vi.useFakeTimers();
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onReady = vi.fn();

    try {
      await adapter.start({ onReady });
      await fake.client.emit('authenticated');
      await vi.advanceTimersByTimeAsync(1000);

      expect(onReady).toHaveBeenCalledWith('owner@c.us');
      expect(fake.client.attachEventListenersCalls).toBe(1);
    } finally {
      await adapter.stop();
      vi.useRealTimers();
    }
  });

  it('treats listeners the library attached at the same moment as attached', async () => {
    vi.useFakeTimers();
    fake.client = new FakeWhatsappClient();
    fake.client.attachEventListeners = async () => {
      throw new Error("Failed to add page binding with name onRemoveMessageEvent: window['onRemoveMessageEvent'] already exists!");
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onReady = vi.fn();
    const loggerError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      await adapter.start({ onReady });
      await fake.client.emit('authenticated');
      await vi.advanceTimersByTimeAsync(1000);
      expect(onReady).toHaveBeenCalledWith('owner@c.us');
      expect(loggerError).not.toHaveBeenCalledWith(expect.anything(), 'WhatsApp event handler failed');
    } finally {
      loggerError.mockRestore();
      await adapter.stop();
      vi.useRealTimers();
    }
  });

  it('reports the current push name from client info when ready', async () => {
    const profileName = 'Test WhatsApp profile';
    fake.client = new FakeWhatsappClient();
    (fake.client.info as { pushname?: string }).pushname = profileName;
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onReady = vi.fn();

    try {
      await adapter.start({ onReady });
      await fake.client.emit('ready');

      expect(onReady).toHaveBeenCalledWith('owner@c.us', { displayName: profileName });
    } finally {
      await adapter.stop();
    }
  });

  it('falls back to the self contact push name when client info has no push name', async () => {
    const profileName = 'Test contact profile';
    fake.client = new FakeWhatsappClient();
    fake.client.getContactByIdResult = { isMe: true, pushname: profileName, name: 'Saved Bot' };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onReady = vi.fn();

    try {
      await adapter.start({ onReady });
      await fake.client.emit('ready');

      expect(onReady).toHaveBeenCalledWith('owner@c.us', { displayName: profileName });
    } finally {
      await adapter.stop();
    }
  });

  it('treats failed contact lookups as not known contacts', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getContactByIdResult = new Error('lookup failed');
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const loggerDebug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);

    try {
      await adapter.start({});

      await expect(adapter.isKnownContact('user@lid')).resolves.toBe(false);
      expect(loggerDebug).toHaveBeenCalledWith(
        { error: fake.client.getContactByIdResult, wid: 'user@lid' },
        'Unable to resolve WhatsApp contact'
      );
    } finally {
      loggerDebug.mockRestore();
    }
  });

  it('lists known chats from the WhatsApp Web chat list', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatsResult = [
      {
        id: { _serialized: 'alice@s.whatsapp.net' },
        name: 'Alice Example',
        timestamp: 1784116800
      },
      {
        id: { _serialized: 'group@g.us' },
        isGroup: true,
        name: 'Ops Group'
      }
    ];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.getKnownChats()).resolves.toMatchObject([
      {
        chatId: 'alice@s.whatsapp.net',
        displayName: 'Alice Example',
        context: 'private',
        lastMessageAt: new Date('2026-07-15T12:00:00.000Z')
      },
      {
        chatId: 'group@g.us',
        displayName: 'Ops Group',
        context: 'group'
      }
    ]);
  });

  it('falls back to direct ChatStore listing when the public Web chat list fails', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatsError = new Error('r');
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({
      require: webChatStoreRequire([{
        id: { _serialized: 'alice@c.us' },
        formattedTitle: 'Alice Example',
        timestamp: 1784116800,
        msgs: { getModelsArray: () => [] }
      }])
    }, async () => {
      await adapter.start({});

      await expect(adapter.getKnownChats()).resolves.toMatchObject([{
        chatId: 'alice@c.us',
        displayName: 'Alice Example',
        context: 'private',
        lastMessageAt: new Date('2026-07-15T12:00:00.000Z')
      }]);
    });
  });

  it('falls back to direct ChatStore messages when the public Web fetch fails', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdError = new Error('r');
    const message = webChatStoreMessage('recent-message', 'hello from chat');
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({
      WWebJS: {
        getMessageModel: (raw: ReturnType<typeof webChatStoreMessage>) => raw.serialize()
      },
      require: webChatStoreRequire([{
        id: { _serialized: 'alice@c.us' },
        msgs: { getModelsArray: () => [message] }
      }])
    }, async () => {
      await adapter.start({});

      await expect(adapter.getChatMessages('alice@c.us', { limit: 20 })).resolves.toMatchObject([{
        id: 'false_alice@c.us_recent-message',
        chatId: 'alice@c.us',
        senderWid: 'alice@c.us',
        fromMe: false,
        body: 'hello from chat',
        context: 'private'
      }]);
    });
  });

  it('retains the WhatsApp timestamp and delivery acknowledgement for serialized group history readback', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdError = new Error('Public fetch unavailable');
    const group = '12345@g.us';
    const id = { id: 'group-marker', remote: group, fromMe: true, _serialized: 'true_12345@g.us_group-marker' };
    const model = { id, from: '123@c.us', to: group, type: 'chat', body: 'original', t: 1784116800, ack: 1, isEphemeral: false };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await withPageGlobals({
      WWebJS: { getMessageModel: () => model },
      require: webChatStoreRequire([{ id: { _serialized: group }, msgs: { getModelsArray: () => [model] } }])
    }, async () => {
      await adapter.start({});
      await expect(adapter.getChatMessages(group, { limit: 5 })).resolves.toMatchObject([{
        chatId: group, fromMe: true, timestamp: new Date(model.t * 1000), body: 'original',
        raw: { id, ack: 1, isEphemeral: false, _data: model }
      }]);
    });
  });

  it('reads linked parent metadata from chat groupMetadata', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      groupMetadata: {
        linkedParent: { _serialized: 'community@g.us' },
        isCommunity: false,
        isCommunityAnnounce: true,
        participants: [],
        ignored: undefined
      }
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    const snapshot = await adapter.getGroupMetadataSnapshot('child@g.us');

    expect(snapshot).toMatchObject({
      chatId: 'child@g.us',
      linkedParent: 'community@g.us',
      isCommunity: false,
      isCommunityAnnounce: true,
      source: 'chat.groupMetadata',
      raw: {
        linkedParent: { _serialized: 'community@g.us' },
        isCommunity: false,
        isCommunityAnnounce: true,
        participants: []
      }
    });
    expect(snapshot.metadataKeys).toEqual([
      'ignored',
      'isCommunity',
      'isCommunityAnnounce',
      'linkedParent',
      'participants'
    ]);
  });

  it('reads current WhatsApp community metadata aliases from chat groupMetadata', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      groupMetadata: {
        subject: 'Community-debugging',
        parentGroup: { user: '120363411782704881', server: 'g.us', _serialized: '120363411782704881@g.us' },
        isParentGroup: false,
        defaultSubgroup: true,
        generalSubgroup: false,
        announce: true
      }
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    const snapshot = await adapter.getGroupMetadataSnapshot('120363428408750116@g.us');

    expect(snapshot).toMatchObject({
      chatId: '120363428408750116@g.us',
      displayName: 'Community-debugging',
      linkedParent: '120363411782704881@g.us',
      isCommunity: false,
      isCommunityAnnounce: true,
      source: 'chat.groupMetadata',
      raw: {
        subject: 'Community-debugging',
        parentGroup: { user: '120363411782704881', server: 'g.us', _serialized: '120363411782704881@g.us' },
        isParentGroup: false,
        defaultSubgroup: true,
        generalSubgroup: false,
        announce: true
      }
    });
    expect(snapshot.metadataKeys).toEqual([
      'announce',
      'defaultSubgroup',
      'generalSubgroup',
      'isParentGroup',
      'parentGroup',
      'subject'
    ]);
  });

  it('enriches parentless default subgroup metadata from the chat model fallback', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      groupMetadata: {
        subject: 'Test Community',
        defaultSubgroup: true
      }
    };
    const getChatModel = vi.fn(async () => ({
      groupMetadata: {
        parentGroupId: 'community@g.us',
        isParentGroup: false
      }
    }));
    const chat = { id: { _serialized: 'default-subgroup@g.us' } };
    const requireModule = vi.fn((moduleName: string) => {
      if (moduleName === 'WAWebCollections') {
        return { Chat: { get: () => chat } };
      }
      if (moduleName === 'WAWebWidFactory') {
        return { createWid: (chatId: string) => ({ _serialized: chatId }) };
      }
      throw new Error(`Unexpected module ${moduleName}`);
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({ require: requireModule, WWebJS: { getChatModel } }, async () => {
      await adapter.start({});
      const snapshot = await adapter.getGroupMetadataSnapshot('default-subgroup@g.us');

      expect(snapshot).toMatchObject({
        chatId: 'default-subgroup@g.us',
        displayName: 'Test Community',
        linkedParent: 'community@g.us',
        isCommunity: false,
        isCommunityAnnounce: true,
        source: 'pupPage.WWebJS.getChatModel'
      });
      expect(snapshot.metadataKeys).toEqual([
        'defaultSubgroup',
        'isParentGroup',
        'parentGroupId',
        'subject'
      ]);
      expect(getChatModel).toHaveBeenCalledWith(chat);
    });
  });

  it('falls back to WWebJS chat model groupMetadata from the page', async () => {
    fake.client = new FakeWhatsappClient();
    const getChatModel = vi.fn(async () => ({
      groupMetadata: {
        linkedParent: 'community@g.us',
        isCommunity: false,
        isCommunityAnnounce: false
      }
    }));
    const chat = { id: { _serialized: 'child@g.us' } };
    const requireModule = vi.fn((moduleName: string) => {
      if (moduleName === 'WAWebCollections') {
        return { Chat: { get: () => chat } };
      }
      if (moduleName === 'WAWebWidFactory') {
        return { createWid: (chatId: string) => ({ _serialized: chatId }) };
      }
      throw new Error(`Unexpected module ${moduleName}`);
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({ require: requireModule, WWebJS: { getChatModel } }, async () => {
      await adapter.start({});
      const snapshot = await adapter.getGroupMetadataSnapshot('child@g.us');

      expect(snapshot).toMatchObject({
        chatId: 'child@g.us',
        linkedParent: 'community@g.us',
        isCommunity: false,
        isCommunityAnnounce: false,
        source: 'pupPage.WWebJS.getChatModel'
      });
      expect(getChatModel).toHaveBeenCalledWith(chat);
    });
  });

  it('falls back to the page group metadata collection', async () => {
    fake.client = new FakeWhatsappClient();
    const collection = {
      update: vi.fn(async () => undefined),
      get: vi.fn(() => ({
        serialize: () => ({
          linkedParent: { user: 'community', server: 'g.us' },
          isCommunity: true
        })
      }))
    };
    const requireModule = vi.fn((moduleName: string) => {
      if (moduleName === 'WAWebCollections') {
        return { GroupMetadata: collection };
      }
      if (moduleName === 'WAWebWidFactory') {
        return { createWid: (chatId: string) => ({ _serialized: chatId }) };
      }
      throw new Error(`Unexpected module ${moduleName}`);
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({ require: requireModule }, async () => {
      await adapter.start({});
      const snapshot = await adapter.getGroupMetadataSnapshot('child@g.us');

      expect(snapshot).toMatchObject({
        chatId: 'child@g.us',
        linkedParent: 'community@g.us',
        isCommunity: true,
        source: 'pupPage.groupMetadataCollection'
      });
      expect(collection.update).toHaveBeenCalledWith({ _serialized: 'child@g.us' });
    });
  });

  it('returns not-found when group metadata is unavailable', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.getGroupMetadataSnapshot('child@g.us')).resolves.toEqual({
      chatId: 'child@g.us',
      metadataKeys: [],
      source: 'not-found'
    });
  });

  it('creates groups through the whatsapp-web.js client and normalizes the result', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.createGroupResult = {
      title: 'BOT-SOAK-20260614-0037-A',
      gid: { _serialized: 'created-group@g.us' },
      participants: {
        'tester@c.us': {
          statusCode: 200,
          message: 'The participant was added successfully',
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      }
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.createGroup('BOT-SOAK-20260614-0037-A', ['tester@c.us']))
      .resolves.toEqual({
      chatId: 'created-group@g.us',
      title: 'BOT-SOAK-20260614-0037-A',
      participants: {
        'tester@c.us': {
          statusCode: 200,
          message: 'The participant was added successfully',
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      }
    });
    expect(fake.client.createGroupCalls).toEqual([
      {
        title: 'BOT-SOAK-20260614-0037-A',
        participants: ['tester@c.us'],
        options: { autoSendInviteV4: false }
      }
    ]);
  });

  it('creates communities through private WhatsApp Web community modules when exposed', async () => {
    fake.client = new FakeWhatsappClient();
    const createCommunity = vi.fn(async () => ({
      wid: { _serialized: 'community@g.us' },
      title: 'Launch Community',
      description: 'Launch coordination',
      defaultSubGroupWid: { _serialized: 'announce@g.us' }
    }));
    const requireModule = vi.fn((moduleName: string) => {
      if (moduleName === 'WAWebCommunityCreateJob') return { createCommunity };
      throw new Error();
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({ require: requireModule }, async () => {
      await adapter.start({});
      await expect(adapter.createCommunity('Launch Community', { description: 'Launch coordination' })).resolves.toEqual({
        chatId: 'community@g.us',
        title: 'Launch Community',
        description: 'Launch coordination',
        announcementGroupChatId: 'announce@g.us'
      });
    });

    expect(createCommunity).toHaveBeenCalledWith({
      title: 'Launch Community',
      subject: 'Launch Community',
      name: 'Launch Community',
      description: 'Launch coordination'
    });
  });

  it('sets community permissions through explicit private probes and verifies metadata', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      groupMetadata: {
        memberAddMode: 'all_member_add',
        allowNonAdminSubGroupCreation: true,
        participants: []
      }
    };
    const chat = { id: 'community@g.us' };
    const setGroupProperty = vi.fn(async () => undefined);
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({
      WWebJS: {
        getChat: vi.fn(async () => chat)
      },
      require: (moduleName: string) => {
        if (moduleName === 'WAWebSetPropertyGroupAction') {
          return { setGroupProperty };
        }
        throw new Error('missing ' + moduleName);
      }
    }, async () => {
      await adapter.start({});
      await adapter.setCommunityMemberAddEveryoneAllowed('community@g.us', true);
      await adapter.setCommunityGroupCreateEveryoneAllowed('community@g.us', true);
    });

    expect(setGroupProperty).toHaveBeenNthCalledWith(1, chat, 'member_add_mode', 'all_member_add');
    expect(setGroupProperty).toHaveBeenNthCalledWith(2, chat, 'allow_non_admin_sub_group_creation', true);
  });

  it('deactivates communities through the private WhatsApp Web probe and verifies metadata', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      groupMetadata: {
        isCommunity: false,
        participants: []
      }
    };
    const communityWid = { _serialized: 'community@g.us' };
    const createWid = vi.fn(() => communityWid);
    const deactivateCommunity = vi.fn(async () => true);
    const requireModule = vi.fn((moduleName: string) => {
      if (moduleName === 'WAWebWidFactory') return { createWid };
      if (moduleName === 'WAWebCommunityDeactivateJob') return { deactivateCommunity };
      throw new Error('missing ' + moduleName);
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({ require: requireModule }, async () => {
      await adapter.start({});
      await adapter.deactivateCommunity('community@g.us');
    });

    expect(createWid).toHaveBeenCalledWith('community@g.us');
    expect(deactivateCommunity).toHaveBeenCalledWith(communityWid);
  });

  it('does not treat unavailable community metadata as verified deactivation', async () => {
    vi.useFakeTimers();
    fake.client = new FakeWhatsappClient();
    const createWid = vi.fn((wid: string) => ({ _serialized: wid }));
    const deactivateCommunity = vi.fn(async () => true);
    const requireModule = vi.fn((moduleName: string) => {
      if (moduleName === 'WAWebWidFactory') return { createWid };
      if (moduleName === 'WAWebCommunityDeactivateJob') return { deactivateCommunity };
      throw new Error('missing ' + moduleName);
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    try {
      await withPageGlobals({ require: requireModule }, async () => {
        await adapter.start({});
        const metadata = vi.spyOn(adapter, 'getGroupMetadataSnapshot')
          .mockRejectedValueOnce(new Error('metadata read failed'))
          .mockResolvedValue({
            chatId: 'community@g.us',
            metadataKeys: [],
            source: 'not-found'
          });
        const pending = adapter.deactivateCommunity('community@g.us');
        const assertion = expect(pending).rejects.toThrow('community state could not be verified as deactivated');

        await vi.advanceTimersByTimeAsync(4000);
        await assertion;
        expect(metadata).toHaveBeenCalledTimes(8);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat community metadata with a missing type flag as verified deactivation', async () => {
    vi.useFakeTimers();
    fake.client = new FakeWhatsappClient();
    const createWid = vi.fn((wid: string) => ({ _serialized: wid }));
    const deactivateCommunity = vi.fn(async () => true);
    const requireModule = vi.fn((moduleName: string) => {
      if (moduleName === 'WAWebWidFactory') return { createWid };
      if (moduleName === 'WAWebCommunityDeactivateJob') return { deactivateCommunity };
      throw new Error('missing ' + moduleName);
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    try {
      await withPageGlobals({ require: requireModule }, async () => {
        await adapter.start({});
        const metadata = vi.spyOn(adapter, 'getGroupMetadataSnapshot').mockResolvedValue({
          chatId: 'community@g.us',
          metadataKeys: [],
          source: 'chat.groupMetadata'
        });
        const pending = adapter.deactivateCommunity('community@g.us');
        const assertion = expect(pending).rejects.toThrow('community state could not be verified as deactivated');

        await vi.advanceTimersByTimeAsync(4000);
        await assertion;
        expect(metadata).toHaveBeenCalledTimes(8);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('sets report-to-admin mode using the Web numeric state (%s)', async (enabled) => {
    fake.client = new FakeWhatsappClient();
    const metadata = { reportToAdminMode: !enabled, participants: [] };
    fake.client.getChatByIdResult = { groupMetadata: metadata };
    const chat = { id: 'group@g.us' };
    const setGroupProperty = vi.fn(async (_chat: unknown, property: string, value: unknown) => {
      expect(property).toBe('report_to_admin_mode');
      expect(value).toBe(enabled ? 1 : 0);
      metadata.reportToAdminMode = value === 1;
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await withPageGlobals({
      WWebJS: { getChat: vi.fn(async () => chat) },
      require: (name: string) => {
        if (name === 'WAWebSetPropertyGroupAction') return { setGroupProperty };
        throw new Error('Unexpected module ' + name);
      }
    }, async () => {
      await adapter.start({});
      await expect(adapter.setGroupReportToAdminMode('group@g.us', enabled)).resolves.toBeUndefined();
    });
    expect(setGroupProperty).toHaveBeenCalledOnce();
    expect(metadata.reportToAdminMode).toBe(enabled);
  });

  it.each(['all_member_share', 'admin_share'] as const)('sets history share mode with one property name (%s)', async (mode) => {
    fake.client = new FakeWhatsappClient();
    const metadata: { memberShareGroupHistoryMode?: string; participants: [] } = { participants: [] };
    fake.client.getChatByIdResult = { groupMetadata: metadata };
    const chat = { id: 'group@g.us' };
    const setGroupProperty = vi.fn(async (_chat: unknown, property: string, value: unknown) => {
      expect(property).toBe('member_share_group_history_mode');
      expect(value).toBe(mode);
      metadata.memberShareGroupHistoryMode = String(value);
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await withPageGlobals({
      WWebJS: { getChat: vi.fn(async () => chat) },
      require: (name: string) => {
        if (name === 'WAWebSetPropertyGroupAction') return { setGroupProperty };
        throw new Error('Unexpected module ' + name);
      }
    }, async () => {
      await adapter.start({});
      await expect(adapter.setGroupHistoryShareMode('group@g.us', mode)).resolves.toBeUndefined();
    });
    expect(setGroupProperty).toHaveBeenCalledOnce();
    expect(metadata.memberShareGroupHistoryMode).toBe(mode);
  });

  it('fails private group property mutations when metadata verification does not change', async () => {
    vi.useFakeTimers();
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = {
      groupMetadata: {
        membershipApprovalMode: false,
        participants: []
      }
    };
    const setGroupProperty = vi.fn(async () => undefined);
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    try {
      await withPageGlobals({
        WWebJS: {
          getChat: vi.fn(async () => ({ id: 'group@g.us' }))
        },
        require: (moduleName: string) => {
          if (moduleName === 'WAWebSetPropertyGroupAction') {
            return { setGroupProperty };
          }
          throw new Error(`Unexpected module ${moduleName}`);
        }
      }, async () => {
        await adapter.start({});
        const pending = adapter.setGroupMembershipApprovalMode('group@g.us', true);
        const assertion = expect(pending).rejects.toThrow('metadata did not change');

        await vi.advanceTimersByTimeAsync(4000);
        await assertion;
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves groups through the group chat', async () => {
    const leave = vi.fn(async () => undefined);
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = { leave };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await adapter.leaveGroup('created-group@g.us');

    expect(leave).toHaveBeenCalledTimes(1);
  });

  it('deletes chats through the WhatsApp chat delete action', async () => {
    const deleteChat = vi.fn(async () => true);
    fake.client = new FakeWhatsappClient();
    fake.client.getChatByIdResult = { delete: deleteChat };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.deleteChat('created-group@g.us')).resolves.toBe(true);

    expect(deleteChat).toHaveBeenCalledTimes(1);
  });

  it('discovers community linked groups through a WhatsApp community iq stanza', async () => {
    fake.client = new FakeWhatsappClient();
    const deprecatedCastStanza = vi.fn(async () => ({
      tag: 'iq',
      attrs: {},
      content: [{
        tag: 'sub_groups',
        attrs: {},
        content: [
          { tag: 'group', attrs: { id: 'child-a', subject: 'Child A', size: '12' }, content: [] },
          { tag: 'group', attrs: { id: 'child-b@g.us', subject: 'Child B' }, content: [] },
          { tag: 'group', attrs: { jid: 'child-c@g.us', name: 'Child C', participant_count: '7' }, content: [] }
        ]
      }, {
        tag: 'default_sub_group',
        attrs: { id: 'announce@g.us', subject: 'Announcements' },
        content: []
      }, {
        tag: 'linked_group',
        attrs: { id: 'general@g.us', subject: 'General', generalSubgroup: 'true' },
        content: []
      }, {
        tag: 'linked_group',
        attrs: { id: 'other-parent-child@g.us', subject: 'Other', parentGroupId: 'other-community@g.us' },
        content: []
      }, {
        tag: 'linked_group',
        attrs: { id: 'community@g.us', subject: 'Parent' },
        content: []
      }]
    }));
    const wap = wapTestModule();
    const requireModule = vi.fn((moduleName: string) => {
      if (moduleName === 'WAWap') return wap;
      if (moduleName === 'WADeprecatedSendIq') return { deprecatedCastStanza };
      if (moduleName === 'WAWebWidFactory') return { createWid: (wid: string) => ({ _serialized: wid, toString: () => wid }) };
      if (moduleName === 'WAWebQuerySubGroupAction') return { queryAndUpdateSubgroupsMetadata: vi.fn(async () => undefined) };
      if (moduleName === 'WAWebCollections') {
        return {
          WAWebUnjoinedSubgroupMetadataCollection: {
            _models: [{
              serialize: () => ({
                id: 'child-d@g.us',
                parentGroupId: 'community@g.us',
                subject: 'Child D',
                size: 9
              })
            }]
          },
          GroupMetadata: {
            _models: [{
              serialize: () => ({
                id: 'child-e@g.us',
                parentGroup: 'community@g.us',
                subject: 'Child E',
                participantCount: 5
              })
            }, {
              serialize: () => ({
                id: 'standalone@g.us',
                subject: 'Standalone'
              })
            }, {
              serialize: () => ({
                id: 'other-community-child@g.us',
                parentGroup: 'other-community@g.us',
                subject: 'Other Community Child'
              })
            }]
          }
        };
      }
      throw new Error();
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await withPageGlobals({ require: requireModule }, async () => {
      await adapter.start({});
      await expect(adapter.getCommunityLinkedGroups('community@g.us')).resolves.toEqual([
        { chatId: 'child-a@g.us', displayName: 'Child A', participantCount: 12 },
        { chatId: 'child-b@g.us', displayName: 'Child B' },
        { chatId: 'child-c@g.us', displayName: 'Child C', participantCount: 7 },
        { chatId: 'announce@g.us', displayName: 'Announcements', isCommunityAnnounce: true, isDefaultSubgroup: true },
        { chatId: 'general@g.us', displayName: 'General', isGeneralSubgroup: true },
        { chatId: 'child-d@g.us', displayName: 'Child D', participantCount: 9 },
        { chatId: 'child-e@g.us', displayName: 'Child E', participantCount: 5 }
      ]);
    });

    expect(deprecatedCastStanza).toHaveBeenCalledWith({
      tag: 'iq',
      attrs: { id: 'iq-1', to: 'community@g.us', type: 'get', xmlns: 'w:g2' },
      content: [{ tag: 'sub_groups', attrs: {}, content: [] }]
    });
  });

  it('redacts identifiers from create-group failure details in adapter errors', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.createGroupResult = 'CreateGroupError: could not add 123456789@c.us';
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.createGroup('BOT-SOAK-20260614-0037-A', ['123456789@c.us']))
      .rejects
      .toThrow('WhatsApp createGroup failed: CreateGroupError: could not add [wid]');
  });

  it('preserves a structured private-probe create-group 429', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pupPage = {
      evaluate: async <T>() => ({
        ok: false,
        error: {
          name: 'ServerStatusCodeError',
          message: 'opaque provider rejection',
          string: 'opaque provider rejection',
          statusCode: 429
        }
      } as T)
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(adapter.createGroup('Launch Crew', ['member@c.us']))
      .rejects.toMatchObject({
        name: 'TransportRateLimitError',
        providerId: 'web',
        method: 'createGroup',
        outcome: 'rejected'
      } satisfies Partial<TransportRateLimitError>);
    expect(fake.client.createGroupCalls).toEqual([]);
  });

  it('returns a created Web group while observing a participant-row 429', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pupPage = {
      evaluate: async <T>() => ({
        ok: true,
        value: {
          chatId: 'created@g.us',
          title: 'Launch Crew',
          participants: {
            'member@c.us': {
              statusCode: 429,
              isGroupCreator: false,
              isInviteV4Sent: false
            }
          }
        }
      } as T)
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    const created = await adapter.createGroup('Launch Crew', ['member@c.us']);

    expect(created.chatId).toBe('created@g.us');
    expect(consumeTransportRateLimitObservation(created)).toMatchObject({
      providerId: 'web',
      method: 'createGroup',
      outcome: 'rejected'
    });
    expect(fake.client.createGroupCalls).toEqual([]);
  });

  it('preserves an invite-send 429 as outcome unknown on the created Web group', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pupPage = {
      evaluate: async <T>() => ({
        ok: true,
        value: {
          chatId: 'created@g.us',
          title: 'Launch Crew',
          rateLimitObservation: {
            code: 'rate_overlimit',
            outcome: 'unknown',
            message: 'opaque provider rejection'
          },
          participants: {
            'member@c.us': {
              statusCode: 429,
              isGroupCreator: false,
              isInviteV4Sent: false
            }
          }
        }
      } as T)
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    const created = await adapter.createGroup('Launch Crew', ['member@c.us']);

    expect(consumeTransportRateLimitObservation(created)).toMatchObject({
      providerId: 'web',
      method: 'createGroup',
      outcome: 'unknown'
    });
  });

  it('preserves a numeric group-picture 429 from the private mutation boundary', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.pupPage = {
      evaluate: async <T>() => ({
        ok: false,
        error: {
          name: 'ServerStatusCodeError',
          message: 'opaque provider rejection',
          string: 'opaque provider rejection',
          statusCode: 429
        }
      } as T)
    };
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    await adapter.start({});

    await expect(adapter.setGroupPicture('group@g.us', {
      filename: 'group.png',
      mimeType: 'image/png',
      buffer: Buffer.from('image')
    })).rejects.toMatchObject({ statusCode: 429 });
  });

  it('logs raw create-group string failures with attempted participants when enabled', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.createGroupResult = 'CreateGroupError: could not add user@lid';
    const adapter = new WhatsappWebJsAdapter({
      WA_TRANSPORT_RAW_ERROR_LOG: 'raw',
      WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000
    } as AppConfig);
    const loggerError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    try {
      await adapter.start({});

      await expect(adapter.createGroup('Launch Crew', ['user@lid']))
        .rejects
        .toThrow('WhatsApp createGroup failed: CreateGroupError: could not add [wid]');

      expect(loggerError).toHaveBeenCalledWith(
        expect.objectContaining({
          transport: 'whatsapp-web.js',
          operation: 'group.create',
          rawError: expect.objectContaining({
            truncated: false,
            value: 'CreateGroupError: could not add user@lid'
          }),
          context: expect.objectContaining({
            truncated: false,
            value: expect.objectContaining({
              titleLength: 11,
              participantWids: ['user@lid'],
              resolvedParticipantWids: ['user@lid'],
              options: {}
            })
          })
        }),
        'WhatsApp transport raw error'
      );
    } finally {
      loggerError.mockRestore();
    }
  });

  it('logs raw create-group thrown errors when enabled', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.createGroupError = new Error('create failed from page runtime');
    const adapter = new WhatsappWebJsAdapter({
      WA_TRANSPORT_RAW_ERROR_LOG: 'redacted',
      WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000
    } as AppConfig);
    const loggerError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    try {
      await adapter.start({});

      await expect(adapter.createGroup('Launch Crew', ['123456789@c.us']))
        .rejects
        .toThrow('create failed from page runtime');

      expect(loggerError).toHaveBeenCalledWith(
        expect.objectContaining({
          transport: 'whatsapp-web.js',
          operation: 'group.create',
          rawError: expect.objectContaining({
            truncated: false,
            value: expect.objectContaining({
              message: 'create failed from page runtime'
            })
          }),
          context: expect.objectContaining({
            truncated: false,
            value: expect.objectContaining({
              participantWids: ['[wid]'],
              resolvedParticipantWids: ['[wid]']
            })
          })
        }),
        'WhatsApp transport raw error'
      );
    } finally {
      loggerError.mockRestore();
    }
  });

  it('does not rederive standalone group participants after WhatsApp rejects the authoritative address', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.contactLidAndPhone.set('user@lid', { lid: 'user@lid', pn: '351123456789@c.us' });
    fake.client.createGroupResults = [
      'CreateGroupError: An unknown error occupied while creating a group',
      {
        title: 'Launch Crew',
        gid: { _serialized: 'created-group@g.us' },
        participants: {}
      }
    ];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.createGroup('Launch Crew', ['user@lid']))
      .rejects.toThrow('WhatsApp createGroup failed');

    expect(fake.client.createGroupCalls).toEqual([
      {
        title: 'Launch Crew',
        participants: ['user@lid'],
        options: { autoSendInviteV4: false }
      }
    ]);
  });

  it('preserves caller-selected WIDs when creating groups with lid participants', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.contactLidAndPhone.set('user@lid', { lid: 'user@lid', pn: '351123456789@c.us' });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await adapter.createGroup('Launch Crew', ['user@lid']);

    expect(fake.client.createGroupCalls).toEqual([
      {
        title: 'Launch Crew',
        participants: ['user@lid'],
        options: { autoSendInviteV4: false }
      }
    ]);
  });

  it('sends documents from file paths', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const dir = await mkdtemp(join(tmpdir(), 'wa-adapter-'));
    const path = join(dir, 'doc.txt');
    await writeFile(path, 'hello');

    await adapter.start({});
    await expect(adapter.sendDocument('user@c.us', {
      filename: 'doc.txt',
      mimeType: 'text/plain',
      path
    })).resolves.toMatchObject({
      messageId: 'true_user@c.us_sent-message-1',
      remoteChatId: 'user@c.us',
      addressMode: 'pn',
      deliveryChatId: 'user@c.us'
    });

    expect(fake.client.sentMessages).toHaveLength(1);
    expect(fake.client.sentMessages[0]).toMatchObject({
      chatId: 'user@c.us',
      privatePage: true,
      options: {
        sendMediaAsDocument: true
      }
    });
  });

  it('rejects oversized documents before Web addressing or private fallback', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await expect(adapter.sendDocument('member@lid', {
      filename: 'oversized.pdf',
      mimeType: 'application/pdf',
      buffer: { length: OUTBOUND_DOCUMENT_MAX_BYTES + 1 } as unknown as Buffer
    }, {
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['member@lid']
      }
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'file_too_large',
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1,
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    });

    expect(fake.client.sentMessages).toEqual([]);
  });

  it('verifies required private phone remotes for document sends', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.sendMessageIds = ['true_351999000104@c.us_3EB0PHONE'];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendDocument('351999000104@c.us', {
      filename: 'history.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF')
    }, {
      requiredRemoteChatId: '351999000104@c.us'
    })).resolves.toMatchObject({
      messageId: 'true_351999000104@c.us_3EB0PHONE',
      remoteChatId: '351999000104@c.us',
      addressMode: 'pn',
      deliveryChatId: '351999000104@c.us'
    });
  });

  it('rejects private sends when WhatsApp remaps a required phone JID to a LID remote', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.sendMessageIds = ['true_10000000000027@lid_3EB0LID'];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendText('351999000104@c.us', 'Catch up here.', {
      requiredRemoteChatId: '351999000104@c.us'
    })).rejects.toMatchObject({
      certainty: 'unknown',
      code: 'remote_verification_failed',
      message: 'sendText failed for 351999000104@c.us; attempts: pn:351999000104@c.us message=true_10000000000027@lid_3EB0LID remote=10000000000027@lid error=sendText returned remote 10000000000027@lid for 351999000104@c.us; expected 351999000104@c.us.'
    });
    expect(fake.client.deletedMessageIds).toEqual(['true_10000000000027@lid_3EB0LID']);
  });

  it('does not retry aliases or use group fallback after an unknown Web send outcome', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.contactLidAndPhone.set('10000000000027@lid', {
      pn: '351999000104@c.us',
      lid: '10000000000027@lid'
    });
    fake.client.privatePageSendErrors.set(
      '10000000000027@lid',
      new Error('Browser connection closed after dispatch')
    );
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendText('10000000000027@lid', 'Catch up here.', {
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['10000000000027@lid']
      }
    })).rejects.toMatchObject({
      certainty: 'unknown',
      code: 'delivery_unknown',
      message: expect.stringContaining(
        'sendText failed for 10000000000027@lid; attempts: lid:10000000000027@lid error=Browser connection closed after dispatch'
      )
    });
    expect(fake.client.sentMessages).toHaveLength(1);
    expect(fake.client.sentMessages[0]).toMatchObject({
      chatId: '10000000000027@lid',
      privatePage: true
    });
  });

  it('does not retry another identity address after the authoritative LID is rejected', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.contactLidAndPhone.set('10000000000027@lid', {
      pn: '351999000104@c.us',
      lid: '10000000000027@lid'
    });
    fake.client.sendMessageIds = ['true_10000000000027@lid_3EB0LID'];
    fake.client.sendMessageAcks = [-1];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendDocument('10000000000027@lid', {
      filename: 'history.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF')
    }, {
      waitForServerAck: true
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'private_address_unavailable'
    });
    expect(fake.client.sentMessages).toMatchObject([
      { chatId: '10000000000027@lid', privatePage: true }
    ]);
  });

  it('surfaces WhatsApp private send-result ACK codes', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.privatePageSendErrors.set('351999000104@c.us', new Error('WhatsApp send result ERROR_UNKNOWN (ackErrorCode 463).'));
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendText('351999000104@c.us', 'Catch up here.', {
      waitForServerAck: true
    })).rejects.toThrow('sendText failed for 351999000104@c.us; attempts: pn:351999000104@c.us error=WhatsApp send result ERROR_UNKNOWN (ackErrorCode 463).');
  });

  it('falls private text sends back to a mentioned group message when configured', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.privatePageSendErrors.set('351999000104@c.us', new Error('WhatsApp send result ERROR_UNKNOWN (ackErrorCode 463).'));
    fake.client.sendMessageIds = ['true_group@g.us_3EB0FALLBACK'];
    fake.client.sendMessageAcks = [1];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendText('351999000104@c.us', 'Catch up here.', {
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351999000104@c.us'],
        quotedMessageId: 'quoted-message-1'
      }
    })).resolves.toMatchObject({
      messageId: 'true_group@g.us_3EB0FALLBACK',
      remoteChatId: 'group@g.us',
      ack: 1,
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351999000104@c.us'],
        quotedMessageId: 'quoted-message-1',
        reason: expect.stringContaining('sendText failed for 351999000104@c.us')
      }
    });
    expect(fake.client.sentMessages).toMatchObject([
      {
        chatId: '351999000104@c.us',
        content: 'Catch up here.',
        privatePage: true
      },
      {
        chatId: 'group@g.us',
        content: '@351999000104 Catch up here.',
        options: {
          mentions: ['351999000104@c.us'],
          quotedMessageId: 'quoted-message-1',
          ignoreQuoteErrors: true
        }
      }
    ]);
  });

  it('falls private document sends back to a group mention and document when configured', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.privatePageSendErrors.set('351999000104@c.us', new Error('WhatsApp send result ERROR_UNKNOWN (ackErrorCode 463).'));
    fake.client.sendMessageIds = [
      'true_group@g.us_3EB0NOTICE',
      'true_group@g.us_3EB0DOCUMENT'
    ];
    fake.client.sendMessageAcks = [1, 1];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendDocument('351999000104@c.us', {
      filename: 'history.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF')
    }, {
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351999000104@c.us']
      }
    })).resolves.toMatchObject({
      messageId: 'true_group@g.us_3EB0DOCUMENT',
      remoteChatId: 'group@g.us',
      ack: 1,
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351999000104@c.us'],
        reason: expect.stringContaining('sendDocument failed for 351999000104@c.us')
      }
    });
    expect(fake.client.sentMessages[1]).toMatchObject({
      chatId: 'group@g.us',
      content: '@351999000104',
      options: { mentions: ['351999000104@c.us'] }
    });
    expect(fake.client.sentMessages[2]).toMatchObject({
      chatId: 'group@g.us',
      options: {
        sendMediaAsDocument: true,
        mentions: ['351999000104@c.us']
      }
    });
  });

  it('waits for WhatsApp server ACK when requested', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.sendMessageIds = ['true_100000000000020@lid_3EB0ACK'];
    fake.client.sendMessageAcks = [0];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    const send = adapter.sendDocument('100000000000020@lid', {
      filename: 'history.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF')
    }, {
      waitForServerAck: true,
      deliveryAckTimeoutMs: 1_000
    });
    await fake.client.emit('message_ack', {
      id: { _serialized: 'true_100000000000020@lid_3EB0ACK' }
    }, 1);

    await expect(send).resolves.toMatchObject({
      messageId: 'true_100000000000020@lid_3EB0ACK',
      remoteChatId: '100000000000020@lid',
      ack: 1,
      addressMode: 'lid',
      deliveryChatId: '100000000000020@lid'
    });
  });

  it('fails verified sends when WhatsApp never ACKs local message creation', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.sendMessageIds = ['true_10000000000027@lid_3EB0LOCALONLY'];
    fake.client.sendMessageAcks = [0];
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendDocument('10000000000027@lid', {
      filename: 'history.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF')
    }, {
      waitForServerAck: true,
      deliveryAckTimeoutMs: 1
    })).rejects.toThrow('sendDocument failed for 10000000000027@lid; attempts: lid:10000000000027@lid message=true_10000000000027@lid_3EB0LOCALONLY remote=10000000000027@lid ack=0 error=Timed out waiting for WhatsApp server ACK for true_10000000000027@lid_3EB0LOCALONLY.');
  });

  it('sends media without the document flag and preserves captions', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const dir = await mkdtemp(join(tmpdir(), 'wa-adapter-'));
    const path = join(dir, 'photo.jpg');
    await writeFile(path, 'photo');

    await adapter.start({});
    await expect(adapter.sendMedia('group@g.us', {
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      path
    }, {
      caption: 'New album Praia added to topomare.de by Bruno',
      waitUntilMsgSent: true
    })).resolves.toEqual({ messageId: 'true_group@g.us_sent-message-1', remoteChatId: 'group@g.us' });

    expect(fake.client.sentMessages).toHaveLength(1);
    expect(fake.client.sentMessages[0]).toMatchObject({
      chatId: 'group@g.us',
      options: {
        caption: 'New album Praia added to topomare.de by Bruno',
        waitUntilMsgSent: true
      }
    });
    expect(fake.client.sentMessages[0]?.options).not.toHaveProperty('sendMediaAsDocument');
  });

  it('passes mentions through text sends', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await adapter.sendText('group@g.us', '@123 choose an option', {
      mentionedWids: ['123@c.us']
    });

    expect(fake.client.sentMessages[0]).toMatchObject({
      chatId: 'group@g.us',
      content: '@123 choose an option',
      options: { mentions: ['123@c.us'] }
    });
  });

  it('splits long text sends before handing them to WhatsApp', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const firstParagraph = 'A'.repeat(TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT - 10);

    await adapter.start({});
    const quotedMessageId = 'false_group@g.us_source-message_user@c.us';
    await adapter.sendText('group@g.us', `${firstParagraph}\n\nSecond chunk`, {
      quotedMessageId,
      mentionedWids: ['123@c.us']
    });

    expect(fake.client.sentMessages).toHaveLength(2);
    expect(Array.from(String(fake.client.sentMessages[0]?.content)).length).toBeLessThanOrEqual(TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT);
    expect(fake.client.sentMessages[0]).toMatchObject({
      chatId: 'group@g.us',
      content: firstParagraph,
      options: {
        quotedMessageId,
        ignoreQuoteErrors: true,
        mentions: ['123@c.us']
      }
    });
    expect(fake.client.sentMessages[1]).toMatchObject({
      chatId: 'group@g.us',
      content: 'Second chunk',
      options: {
        quotedMessageId,
        ignoreQuoteErrors: true,
        mentions: ['123@c.us']
      }
    });
  });

  it('uses cached WhatsApp messages for quoted text replies', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const quotedMessageId = 'false_group@g.us_source-message_user@c.us';
    const quoted = {
      ...rawMessage({
        id: 'source-message',
        from: 'group@g.us',
        to: 'owner@c.us',
        author: 'user@c.us',
        fromMe: false,
        body: 'question'
      }),
      reply: vi.fn(async (content: unknown, chatId?: string, options?: Record<string, unknown>) => ({
        id: {
          _serialized: 'true_group@g.us_3EB0REPLY',
          remote: { _serialized: 'group@g.us' }
        },
        content,
        chatId,
        options
      }))
    };

    await adapter.start({});
    await fake.client.emit('message', quoted);
    await adapter.sendText('group@g.us', 'answer', {
      quotedMessageId,
      mentionedWids: ['user@c.us']
    });

    expect(quoted.reply).toHaveBeenCalledWith('answer', 'group@g.us', {
      ignoreQuoteErrors: true,
      mentions: ['user@c.us']
    });
    expect(fake.client.sentMessages).toHaveLength(0);
  });

  it('fails closed for required quoted text replies', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const quotedMessageId = 'false_group@g.us_source-message_user@c.us';

    await adapter.start({});
    await adapter.sendText('group@g.us', 'answer', {
      quotePolicy: {
        mode: 'required',
        messageId: quotedMessageId,
        sourceChatId: 'group@g.us',
        reason: 'test'
      },
      quotedMessageId
    });

    expect(fake.client.sentMessages[0]).toMatchObject({
      chatId: 'group@g.us',
      content: 'answer',
      options: {
        quotedMessageId,
        ignoreQuoteErrors: false
      }
    });
  });

  it('rejects required quoted text replies when WhatsApp cannot build reply context', async () => {
    fake.client = new FakeWhatsappClient();
    const quotedMessageId = 'false_group@g.us_source-message_user@c.us';
    fake.client.quoteInspectResults.set(quotedMessageId, {
      found: true,
      canReply: false,
      messageId: quotedMessageId
    });
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await expect(adapter.sendText('group@g.us', 'answer', {
      quotePolicy: {
        mode: 'required',
        messageId: quotedMessageId,
        sourceChatId: 'group@g.us',
        reason: 'test'
      },
      quotedMessageId
    })).rejects.toThrow(`Required quoted message cannot be used as a WhatsApp reply context: ${quotedMessageId}`);

    expect(fake.client.sentMessages).toHaveLength(0);
  });

  it('evicts old raw messages from the media lookup cache', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, { messageCacheLimit: 2 });

    await adapter.start({});
    await fake.client.emit('message', rawMediaMessage('message-1'));
    await fake.client.emit('message', rawMediaMessage('message-2'));
    await fake.client.emit('message', rawMediaMessage('message-3'));

    await expect(adapter.downloadMedia('false_user@c.us_message-1')).resolves.toBeNull();
    await expect(adapter.downloadMedia('false_user@c.us_message-2')).resolves.toMatchObject({
      filename: 'message-2.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('message-2')
    });
  });

  it('rejects direct pin and unpin calls because whatsmeow owns them', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});

    await expect(adapter.pinMessage('false_group@g.us_message-1_user@lid', 86400))
      .rejects.toThrow('pinMessage is owned by whatsmeow');
    await expect(adapter.unpinMessage('false_group@g.us_message-1_user@lid'))
      .rejects.toThrow('unpinMessage is owned by whatsmeow');
  });

  it('sends a native scheduled event through the public Web client', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await adapter.sendScheduledEvent('group@g.us', {
      title: 'Planning',
      startsAt: new Date('2026-06-10T12:00:00.000Z'),
      endsAt: new Date('2026-06-10T13:00:00.000Z'),
      description: 'Planning session',
      location: 'Lisbon',
      timezone: 'Europe/Lisbon'
    });

    expect(fake.client.sentMessages[0]).toEqual(expect.objectContaining({
      chatId: 'group@g.us',
      content: expect.objectContaining({
        name: 'Planning',
        startTimeTs: Date.parse('2026-06-10T12:00:00Z') / 1000,
        eventSendOptions: expect.objectContaining({
          endTimeTs: Date.parse('2026-06-10T13:00:00Z') / 1000,
          description: 'Planning session',
          location: 'Lisbon'
        })
      })
    }));
  });
});

class FakeWhatsappClient {
  readonly listeners = new Map<string, (...args: any[]) => unknown>();
  readonly sentMessages: Array<{ chatId: string; content: unknown; options?: Record<string, unknown>; privatePage?: boolean }> = [];
  readonly deletedMessageIds: string[] = [];
  readonly createGroupCalls: Array<{ title: string; participants: string[]; options?: Record<string, unknown> }> = [];
  readonly pairingCodeProbeCalls: Array<{
    phoneNumber: string;
    showNotification: boolean;
    readinessTimeoutMs?: number;
  }> = [];
  readonly pairingCodeProbeResults: Array<string | Error> = [];
  readonly info = { wid: { _serialized: 'owner@c.us' }, platform: 'android' };
  initializeCalls = 0;
  destroyCalls = 0;
  logoutCalls = 0;
  removeAllListenersCalls = 0;
  attachEventListenersCalls = 0;
  initializeError: Error | undefined;
  initializeGate: Promise<void> | undefined;
  destroyGate: Promise<void> | undefined;
  syncHistoryCalls: string[] = [];
  syncHistoryResult = false;
  pollVoteCalls: string[] = [];
  pollVotesByMessageId = new Map<string, unknown[] | Error>();
  messagesById = new Map<string, unknown>();
  sendMessageIds: string[] = [];
  sendMessageAcks: number[] = [];
  quoteInspectResults = new Map<string, { found: boolean; canReply: boolean; messageId?: string | undefined }>();
  contactLidAndPhone = new Map<string, { lid?: string; pn?: string }>();
  privatePageSendErrors = new Map<string, Error>();
  createGroupError: Error | undefined;
  createGroupResults: unknown[] = [];
  createGroupResult: unknown = {
    title: 'Created Group',
    gid: { _serialized: 'created-group@g.us' },
    participants: {}
  };
  getContactByIdResult: unknown = { isMyContact: true };
  getChatsError: Error | undefined;
  getChatsResult: unknown[] = [];
  getChatByIdError: Error | undefined;
  getChatByIdResult: unknown = { participants: [] };
  pupPage: { evaluate<T>(pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T> } | undefined = {
    evaluate: async <T>(
      pageFunction: (...args: any[]) => T | Promise<T>,
      ...args: any[]
    ): Promise<T> => {
      const request = privateProbeRequestFromEvaluateArgs(args);
      if (request?.probeId === 'session.pairingCode.request' && request.mode === 'execute') {
        const input = request.input as { phoneNumber: string; showNotification: boolean };
        this.pairingCodeProbeCalls.push(input);
        const result = this.pairingCodeProbeResults.shift() ?? 'ABCD1234';
        if (result instanceof Error) {
          throw result;
        }
        return { ok: true, value: { code: result } } as T;
      }
      if (request?.probeId === 'message.private.send') {
        if (request.mode === 'detect') {
          return { ok: true, value: { status: 'available' } } as T;
        }
        const input = request.input as { targetChatId?: string; content?: string; options?: Record<string, unknown> } | undefined;
        if (input?.targetChatId) {
          return {
            ok: true,
            value: await this.sendPrivatePageMessage(input.targetChatId, input.content ?? '', input.options ?? {})
          } as T;
        }
      }
      if (request?.probeId === 'message.quote.inspect') {
        if (request.mode === 'detect') {
          return { ok: true, value: { status: 'available' } } as T;
        }
        const input = request.input as { quotedMessageId?: string } | undefined;
        const quotedMessageId = input?.quotedMessageId ?? '';
        return {
          ok: true,
          value: this.quoteInspectResults.get(quotedMessageId) ?? {
            found: true,
            canReply: true,
            messageId: quotedMessageId
          }
        } as T;
      }
      if (request?.probeId === 'group.participant.add') {
        if (request.mode === 'detect') {
          return { ok: true, value: { status: 'available' } } as T;
        }
        const input = request.input as { participantWid?: string } | undefined;
        const participantWid = input?.participantWid ?? '';
        const chat = this.getChatByIdResult as {
          addParticipants?: (participantWids: string[]) => Promise<unknown>;
        };
        if (typeof chat.addParticipants !== 'function') {
          throw new Error('Fake group participant add is unavailable.');
        }
        const raw = await chat.addParticipants([participantWid]);
        const row = raw && typeof raw === 'object'
          ? (raw as Record<string, Record<string, unknown>>)[participantWid]
          : undefined;
        return {
          ok: true,
          value: {
            participantWid,
            ...(row ?? {}),
            isInviteV4Sent: false
          }
        } as T;
      }
      return pageFunction(...args);
    }
  };

  on(event: string, listener: (...args: any[]) => unknown): void {
    this.listeners.set(event, listener);
  }

  removeAllListeners(): void {
    this.removeAllListenersCalls += 1;
    this.listeners.clear();
  }

  async emit(event: string, ...args: any[]): Promise<void> {
    await this.listeners.get(event)?.(...args);
  }

  async initialize(): Promise<void> {
    this.initializeCalls += 1;
    if (this.initializeError) {
      throw this.initializeError;
    }
    await this.initializeGate;
  }

  async destroy(): Promise<void> {
    this.destroyCalls += 1;
    await this.destroyGate;
  }

  async attachEventListeners(): Promise<void> {
    this.attachEventListenersCalls += 1;
  }

  async logout(): Promise<void> {
    this.logoutCalls += 1;
  }

  async syncHistory(chatId: string): Promise<boolean> {
    this.syncHistoryCalls.push(chatId);
    return this.syncHistoryResult;
  }

  async getPollVotes(messageId: string): Promise<unknown[]> {
    this.pollVoteCalls.push(messageId);
    const result = this.pollVotesByMessageId.get(messageId);
    if (result instanceof Error) {
      throw result;
    }
    return result ?? [];
  }

  async getMessageById(messageId: string): Promise<unknown | null> {
    return this.messagesById.get(messageId) ?? null;
  }

  async getContactLidAndPhone(userIds: string | string[]): Promise<Array<{ lid?: string; pn?: string }>> {
    const ids = Array.isArray(userIds) ? userIds : [userIds];
    return ids.map((id) => this.contactLidAndPhone.get(id) ?? {});
  }

  async sendMessage(chatId: string, content: unknown, options?: Record<string, unknown>): Promise<unknown> {
    this.sentMessages.push({
      chatId,
      content,
      ...(options ? { options } : {})
    });
    const serialized = this.sendMessageIds.shift() ?? `true_${chatId}_sent-message-1`;
    const ack = this.sendMessageAcks.shift();
    return {
      id: {
        _serialized: serialized,
        remote: remoteFromSerializedMessageId(serialized)
          ? { _serialized: remoteFromSerializedMessageId(serialized) }
          : undefined
      },
      ...(ack !== undefined ? { ack } : {}),
      delete: async () => {
        this.deletedMessageIds.push(serialized);
      }
    };
  }

  private async sendPrivatePageMessage(chatId: string, content: unknown, options?: Record<string, unknown>): Promise<unknown> {
    this.sentMessages.push({
      chatId,
      content,
      privatePage: true,
      ...(options ? { options } : {})
    });
    const error = this.privatePageSendErrors.get(chatId);
    if (error) {
      throw error;
    }
    const serialized = this.sendMessageIds.shift() ?? `true_${chatId}_sent-message-1`;
    const ack = this.sendMessageAcks.shift();
    return {
      id: {
        _serialized: serialized,
        remote: { _serialized: remoteFromSerializedMessageId(serialized) ?? chatId }
      },
      ...(ack !== undefined ? { ack } : {}),
      delete: async () => {
        this.deletedMessageIds.push(serialized);
      }
    };
  }

  async createGroup(title: string, participants: string[], options?: Record<string, unknown>): Promise<unknown> {
    this.createGroupCalls.push({ title, participants, ...(options ? { options } : {}) });
    if (this.createGroupError) {
      throw this.createGroupError;
    }
    if (this.createGroupResults.length > 0) {
      return this.createGroupResults.shift();
    }
    return this.createGroupResult;
  }

  async getChats(): Promise<unknown[]> {
    if (this.getChatsError) {
      throw this.getChatsError;
    }
    return this.getChatsResult;
  }

  async getChatById(): Promise<unknown> {
    if (this.getChatByIdError) {
      throw this.getChatByIdError;
    }
    return this.getChatByIdResult;
  }

  async getContactById(): Promise<unknown> {
    if (this.getContactByIdResult instanceof Error) {
      throw this.getContactByIdResult;
    }
    return this.getContactByIdResult;
  }
}

function remoteFromSerializedMessageId(messageId: string): string | undefined {
  return (/^(?:true|false)_([^_]+)_[^_]+$/.exec(messageId))?.[1];
}

function privateProbeRequestFromEvaluateArgs(args: any[]): { probeId?: string; mode?: string; input?: unknown } | undefined {
  return args.find((arg) => arg && typeof arg === 'object' && typeof arg.probeId === 'string');
}

async function withPageGlobals(globals: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  const runtime = globalThis as Record<string, unknown>;
  const hadKey = new Map<string, boolean>();
  const previousValue = new Map<string, unknown>();

  for (const [key, value] of Object.entries(globals)) {
    hadKey.set(key, Object.prototype.hasOwnProperty.call(runtime, key));
    previousValue.set(key, runtime[key]);
    runtime[key] = value;
  }

  try {
    await run();
  } finally {
    for (const key of Object.keys(globals)) {
      if (hadKey.get(key) === true) {
        runtime[key] = previousValue.get(key);
      } else {
        delete runtime[key];
      }
    }
  }
}

function wapTestModule(): { generateId(): string; wap(tag: string, attrs: Record<string, unknown>, content?: unknown[]): unknown } {
  return {
    generateId: () => 'iq-1',
    wap: (tag, attrs, content = []) => ({ tag, attrs, content })
  };
}

function rawMessage(input: {
  id: string;
  from: string;
  to: string;
  author?: string | undefined;
  fromMe: boolean;
  body: string;
}) {
  const chatId = input.fromMe ? input.to : input.from;
  const author = input.author ?? (input.fromMe ? undefined : input.from);
  return {
    id: {
      id: input.id,
      fromMe: input.fromMe,
      remote: { _serialized: chatId },
      ...(chatId.endsWith('@g.us') && author ? { participant: { _serialized: author } } : {})
    },
    from: input.from,
    to: input.to,
    ...(input.author ? { author: input.author } : {}),
    fromMe: input.fromMe,
    timestamp: 1781059700,
    type: 'chat',
    body: input.body,
    hasMedia: false,
    links: [],
    mentionedIds: []
  };
}

function rawMediaMessage(id: string) {
  return {
    ...rawMessage({
      id,
      from: 'user@c.us',
      to: 'owner@c.us',
      fromMe: false,
      body: ''
    }),
    hasMedia: true,
    links: [],
    downloadMedia: async () => ({
      filename: `${id}.txt`,
      mimetype: 'text/plain',
      data: Buffer.from(id).toString('base64')
    })
  };
}

function webChatStoreMessage(id: string, body: string) {
  const serialized = rawMessage({
    id,
    from: 'alice@c.us',
    to: 'owner@c.us',
    fromMe: false,
    body
  });
  return {
    ...serialized,
    t: serialized.timestamp,
    serialize: () => serialized
  };
}

function webChatStoreRequire(chats: unknown[]) {
  return (moduleName: string) => {
    switch (moduleName) {
      case 'WAWebCollections':
        return { Chat: { getModelsArray: () => chats } };
      case 'WAWebChatLoadMessages':
        return { loadEarlierMsgs: vi.fn(async () => []) };
      default:
        throw new Error(`Unexpected module ${moduleName}`);
    }
  };
}

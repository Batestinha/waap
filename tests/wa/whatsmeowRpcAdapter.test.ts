import { isReachoutTimelockError } from '../../src/platform/transport/privateMessageSafety';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/platform/config/runtimeConfig';
import { buildGroupParticipantIdentityEvidence } from '../../src/platform/identity/groupParticipantIdentityEvidence';
import { createWhatsmeowTransportProvider } from '../../src/platform/transport/factory';
import {
  findTransportRateLimitError,
  isPrivateAddressUnavailableTransportError,
  TransportDeliveryError,
  TransportGroupNotFoundError,
  TransportGroupNotMemberError,
  TransportProviderUnavailableError,
  TransportRateLimitError
} from '../../src/platform/transport/transportErrors';
import {
  MockTransportAdapter,
  requiredQuotePolicy,
  type NormalizedMessage,
  type TransportMessageObservation
} from '../support/transportTypes';
import {
  nativeGroupMutationRequestTimeoutMs,
  WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS,
  WhatsmeowRpcAdapter,
  whatsmeowStoreDsn
} from '../../src/platform/transport/whatsmeowRpcAdapter';
import { TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT } from '../../src/platform/transport/textChunking';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../src/platform/transport/transportFileLoader';
import { clearStickerConformanceCache } from '../../src/platform/transport/stickerPackConformance';
import { consumeTransportRateLimitObservation } from '../../src/platform/transport/transportRateLimitObservation';
import type { ProtocolNode } from '../../src/platform/transport/protocol/protocolNode';
import { ProtocolIqError } from '../../src/platform/transport/protocol/protocolSocket';
import { daemonCommunityMutationLedgerStore } from '../../src/platform/transport/protocol/communityLedgerStores';
import { fakeProtocolDaemon, groupMetadataResultNode, type FakeProtocolDaemon } from '../support/fakeProtocolDaemon';
import { IdentityAddressTestDouble } from '../identityAddressTestDouble';
import { logger } from '../../src/platform/logging/logger';

const REQUIRED_CREATOR_EVIDENCE = buildGroupParticipantIdentityEvidence({
  identityId: 'identity-123',
  canonicalWid: '351900000001@c.us',
  targets: {
    phoneNumberJid: '351900000001@s.whatsapp.net',
    storageJid: '100000000000001@lid'
  },
  correlationWids: [
    '351900000001@s.whatsapp.net',
    '100000000000001@lid'
  ]
});

const REQUIRED_CREATOR_PROVIDER_OBSERVATION = {
  jid: '100000000000001@lid',
  phoneNumber: '351900000001@s.whatsapp.net',
  lid: '100000000000001@lid'
} as const;

describe('WhatsmeowRpcAdapter', () => {
  const profileName = 'Perfil de ensaio';

  it('surfaces quick-reply app-state rate limits on the paced lookup', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ code: 'rate_overlimit', outcome: 'rejected', message: 'provider rate limit' }), { status: 429 }
    ));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.listQuickReplies()).rejects.toMatchObject({ method: 'listQuickReplies', source: 'provider' });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:32145/v1/business/quick-replies', expect.objectContaining({ method: 'GET' })
    );
  });

  it('uses the membership error code without interpreting arbitrary forbidden responses', async () => {
    for (const code of ['group_not_member', undefined]) {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(
        JSON.stringify({ code, message: 'forbidden' }), { status: 403 }
      ));
      const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
      const failure = await adapter.getGroupCapabilities('fixture@g.us').catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure instanceof TransportGroupNotMemberError).toBe(code === 'group_not_member');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
  it('serializes album member caption mentions and the parent reply', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'sent' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const chatId = 'fixture@g.us';
    const requestId = 'request';
    const quotedMessageId = 'false_fixture@g.us_original_123@lid';
    await adapter.sendNativeAlbumPart(chatId, requestId,
      { kind: 'parent', images: 2, videos: 0, quotePolicy: requiredQuotePolicy(quotedMessageId, chatId) });
    await adapter.sendNativeAlbumPart(chatId, requestId, { kind: 'item', index: 0, caption: 'Hi @123',
      mentionedWids: ['123@lid', '123@lid'], mentionAll: true, filename: 'trail.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('fake') });

    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), JSON.parse(String(init?.body))])).toEqual([
      ['http://127.0.0.1:32145/v1/send/album-part', { chatId, requestId, kind: 'parent', images: 2, videos: 0,
        quotedMessageId, quoteRequired: true }],
      ['http://127.0.0.1:32145/v1/send/album-part', { chatId, requestId, kind: 'item', index: 0, caption: 'Hi @123',
        mentionedWids: ['123@lid'], mentionAll: true, filename: 'trail.jpg', mimeType: 'image/jpeg', dataBase64: 'ZmFrZQ==' }]
    ]);
  });

  it('deletes a conversation through the native app-state RPC', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.deleteChat('fixture@g.us')).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/chats/delete', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ chatId: 'fixture@g.us' })
    }));
  });

  it('sends event cards with their call and guest options, as WhatsApp Web did', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'true_fixture@g.us_EVENT1' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const startsAt = new Date('2026-12-20T09:00:00Z');
    const body = (call: number) => JSON.parse(String(fetchImpl.mock.calls[call]![1]!.body)) as Record<string, unknown>;
    await adapter.sendScheduledEvent('fixture@g.us', { title: 'Climb', startsAt, timezone: 'Europe/Lisbon' });
    await adapter.sendScheduledEvent('fixture@g.us', { title: 'Climb', startsAt, timezone: 'Europe/Lisbon', call: 'video', extraGuestsAllowed: true }, 'console:event-1');
    expect(fetchImpl.mock.calls[0]![0]).toBe('http://127.0.0.1:32145/v1/send/event');
    expect(body(0)).toEqual({ chatId: 'fixture@g.us', title: 'Climb', startsAt: startsAt.toISOString(), call: 'none' });
    expect(body(1)).toMatchObject({ call: 'video', extraGuestsAllowed: true, idempotencyKey: 'console:event-1' });

    await adapter.sendNativeWebMessage('fixture@g.us', { kind: 'event.edit', messageId: 'true_fixture@g.us_EVENT1', title: 'Climb', startsAt: startsAt.toISOString() });
    await adapter.sendNativeWebMessage('fixture@g.us', {
      kind: 'event.edit', messageId: 'true_fixture@g.us_EVENT1', title: 'Climb', startsAt: startsAt.toISOString(), call: 'none', extraGuestsAllowed: false
    });
    await adapter.sendNativeWebMessage('fixture@g.us', { kind: 'event.cancel', messageId: 'true_fixture@g.us_EVENT1' });
    expect(fetchImpl.mock.calls[2]![0]).toBe('http://127.0.0.1:32145/v1/events/edit');
    // An edit without a call keeps the event's link: the daemon reads the absent key that way.
    expect(body(2)).not.toHaveProperty('call');
    expect(body(3)).toMatchObject({ call: 'none', extraGuestsAllowed: false });
    expect(body(4)).toEqual({ messageId: 'true_fixture@g.us_EVENT1', cancel: true });
  });

  it('does not report native deletion complete or retry when the daemon rejects it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ message: 'Native delete rejected' }), { status: 500 }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.deleteChat('fixture@g.us')).rejects.toThrow('Native delete rejected');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('defaults the daemon store DSN to a dedicated whatsmeow schema', () => {
    expect(whatsmeowStoreDsn({
      DATABASE_URL: 'postgresql://user:pass@postgres:5432/wa_bot?schema=public',
      WA_WHATSMEOW_STORE_DSN: ''
    })).toBe('postgresql://user:pass@postgres:5432/wa_bot?schema=whatsmeow');
  });

  it('uses an explicit daemon store DSN when configured', () => {
    expect(whatsmeowStoreDsn({
      DATABASE_URL: 'postgresql://user:pass@postgres:5432/wa_bot?schema=public',
      WA_WHATSMEOW_STORE_DSN: 'postgresql://user:pass@postgres:5432/wa_bot?schema=custom_whatsmeow'
    })).toBe('postgresql://user:pass@postgres:5432/wa_bot?schema=custom_whatsmeow');
  });

  it('reads known groups from the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse([
      { chatId: 'group@g.us', displayName: 'Group Name' }
    ]));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getKnownGroups()).resolves.toEqual([
      { chatId: 'group@g.us', displayName: 'Group Name' }
    ]);

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/groups', expect.objectContaining({
      method: 'GET'
    }));
  });

  it('converts the structured group_not_found RPC code into a typed transport error', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ code: 'group_not_found', message: 'opaque daemon detail' }),
      { status: 404, headers: { 'content-type': 'application/json' } }
    ));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getGroupMetadataSnapshot('missing@g.us')).rejects.toBeInstanceOf(
      TransportGroupNotFoundError
    );
  });

  it('reports WhatsApp\'s 463 time-lock on a send as not sent, marked for the pace gate', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ code: 'reachout_timelock', message: 'server returned error 463' }),
      { status: 403, headers: { 'content-type': 'application/json' } }
    ));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const error = await adapter.sendText('stranger@lid', 'hello').catch((failure: unknown) => failure);
    // Not sent (safe to retry later); the daemon's code stays in the cause chain, where the pace gate looks.
    expect(error).toMatchObject({ certainty: 'not_sent' });
    expect(isReachoutTimelockError(error)).toBe(true);
  });

  it('passes WhatsApp\'s time-lock notice on, with its end', async () => {
    const locks: unknown[] = [];
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>(), onReachoutTimelock: (lock) => { locks.push(lock); } });
    const handle = (adapter as unknown as { handleEvent(event: unknown): Promise<unknown> }).handleEvent.bind(adapter);
    await handle({ type: 'reachout_timelock', at: '2026-12-09T19:00:00Z', reachoutTimelock: { active: true, endsAt: '2026-12-10T06:00:00Z' } });
    await handle({ type: 'reachout_timelock', at: '2026-12-09T19:00:00Z', reachoutTimelock: { active: false } });
    await handle({ type: 'reachout_timelock', reachoutTimelock: { active: true, enforcementType: 'RESTRICT_ALL_COMPANIONS' } });
    await handle({ type: 'temporary_ban', reachoutTimelock: { active: true, enforcementType: 'TEMPORARY_BAN' } });
    await handle({ type: 'reachout_timelock', reachoutTimelock: { active: 'false' } });
    expect(locks).toEqual([{ active: true, endsAt: Date.parse('2026-12-10T06:00:00Z') }, { active: false },
      { active: true, enforcementType: 'RESTRICT_ALL_COMPANIONS' }, { active: true, temporary: true, enforcementType: 'TEMPORARY_BAN' }]);
  });

  it('bounds whatsmeow health requests to two seconds', async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => reject(new Error('health request aborted')), { once: true });
      });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    try {
      const health = adapter.getCurrentBotWid();
      const rejection = expect(health).rejects.toThrow('health request aborted');
      await vi.advanceTimersByTimeAsync(1_999);
      expect(requestSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds native group reads and forwards caller cancellation', async () => {
    vi.useFakeTimers();
    const requestSignals: AbortSignal[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init?.signal;
      if (!signal) {
        throw new Error('missing request signal');
      }
      requestSignals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('group read aborted')), { once: true });
      });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    try {
      const timedRead = adapter.getGroupCapabilities('group@g.us');
      const timedRejection = expect(timedRead).rejects.toThrow('group read aborted');
      await vi.advanceTimersByTimeAsync(WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS - 1);
      expect(requestSignals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await timedRejection;
      expect(requestSignals[0]?.aborted).toBe(true);

      const controller = new AbortController();
      const canceledRead = adapter.getGroupMetadataSnapshot('group@g.us', {
        signal: controller.signal
      });
      const canceledRejection = expect(canceledRead).rejects.toThrow('group read aborted');
      await Promise.resolve();
      controller.abort(new Error('operator deadline elapsed'));
      await canceledRejection;
      expect(requestSignals[1]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves contacts through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.saveContactToAddressBook('new@c.us', 'New Person (Escalada)')).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/contacts/save', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ wid: 'new@c.us', contactName: 'New Person (Escalada)' })
    }));
  });

  it('keeps saved first-name fields separate from full display labels', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse([
      { wid: '351900000001@s.whatsapp.net', displayName: 'Fixture Person (Escalada)', firstName: 'Fixture' },
      { wid: '351900000002@s.whatsapp.net', displayName: 'Other Person' }
    ]));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.getKnownContacts()).resolves.toEqual([
      { wid: '351900000001@s.whatsapp.net', displayName: 'Fixture Person (Escalada)', firstName: 'Fixture' },
      { wid: '351900000002@s.whatsapp.net', displayName: 'Other Person' }
    ]);
  });

  it('loads push names and usernames through the batched daemon profile API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse([
      { wid: '351900000001@c.us', pushName: 'Ana', username: 'ana' },
      { wid: '351900000002@c.us', pushName: '   ', username: '' }
    ]));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getUserProfileNames([
      '351900000001@c.us',
      '351900000002@c.us'
    ])).resolves.toEqual([
      { wid: '351900000001@c.us', pushName: 'Ana', username: 'ana' },
      { wid: '351900000002@c.us' }
    ]);
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/contacts/profile-names',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ wids: ['351900000001@c.us', '351900000002@c.us'] })
      })
    );
  });

  it('chunks large profile-name lookups at the daemon request limit', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { wids: string[] };
      return jsonResponse(body.wids.map((wid) => ({ wid })));
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const wids = Array.from({ length: 513 }, (_, index) => `3519${String(index).padStart(8, '0')}@c.us`);

    await expect(adapter.getUserProfileNames(wids)).resolves.toHaveLength(513);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).wids).toHaveLength(512);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body)).wids).toHaveLength(1);
  });

  it('sets the account display name through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.setAccountDisplayName('Bot Platform')).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/account/display-name', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ displayName: 'Bot Platform' })
    }));
  });

  it('sends plain text through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'msg-1',
      remoteChatId: 'user@c.us',
      addressMode: 'pn'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendText('user@c.us', 'hello')).resolves.toMatchObject({
      messageId: 'msg-1',
      remoteChatId: 'user@c.us',
      addressMode: 'pn'
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/text', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ chatId: 'user@c.us', text: 'hello' })
    }));
  });

  it('uses a distinct stable provider key for every direct RPC text chunk', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'msg-1',
      remoteChatId: 'user@c.us',
      addressMode: 'direct'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const first = 'A'.repeat(TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT - 10);

    await adapter.sendText('user@c.us', `${first}\n\nSecond chunk`, {
      idempotencyKey: 'flow-step:session-1:step-1'
    });

    const sends = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/v1/send/text'));
    expect(sends).toEqual([
      [
        'http://127.0.0.1:32145/v1/send/text',
        expect.objectContaining({
          body: JSON.stringify({
            chatId: 'user@c.us',
            text: first,
            idempotencyKey: 'flow-step:session-1:step-1:chunk:0'
          })
        })
      ],
      [
        'http://127.0.0.1:32145/v1/send/text',
        expect.objectContaining({
          body: JSON.stringify({
            chatId: 'user@c.us',
            text: 'Second chunk',
            idempotencyKey: 'flow-step:session-1:step-1:chunk:1'
          })
        })
      ]
    ]);
  });

  it('sends long template bodies with only each page’s native mention recipients and stable retry keys', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'message-1', remoteChatId: '123@g.us', addressMode: 'direct' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const text = `${'A'.repeat(3498)} @123456789 ${'B'.repeat(3500)} @all @456789@g.us`;
    await adapter.sendText('123@g.us', text, { inlineMentions: true, mentionedWids: ['123456789@c.us'],
      mentionAll: true, groupMentions: [{ groupJid: '456789@g.us', groupSubject: 'Walks' }], idempotencyKey: 'template-job' });
    const pages = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/v1/send/text'))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.map(page => page.text).join('')).toBe(text);
    pages.forEach((page, index) => {
      expect(page.idempotencyKey).toBe(`template-job:chunk:${index}`);
      expect(Boolean(page.mentionedWids?.length)).toBe(page.text.includes('@123456789'));
      expect(Boolean(page.mentionAll)).toBe(page.text.includes('@all'));
      expect(Boolean(page.groupMentions?.length)).toBe(page.text.includes('@456789@g.us'));
    });
  });

  it('marks normal RPCs unavailable after health reports an unpaired daemon', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/v1/health')) {
        return jsonResponse({
          providerId: 'whatsmeow',
          ready: false,
          connected: true
        });
      }
      return jsonResponse({
        messageId: 'msg-1',
        remoteChatId: 'user@c.us',
        addressMode: 'pn'
      });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      mode: 'hybrid',
      fallbackReason: 'Whatsmeow daemon is connected but not paired yet.',
      components: [
        {
          providerId: 'whatsmeow',
          ready: false,
          connected: true,
          state: 'starting'
        }
      ]
    });
    await expect(adapter.sendText('user@c.us', 'hello')).rejects.toBeInstanceOf(TransportProviderUnavailableError);
  });

  it('preserves the provider-native whatsmeow account JID after removing its device suffix', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      providerId: 'whatsmeow',
      ready: true,
      connected: true,
      userJid: '351999000101:25@s.whatsapp.net'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getCurrentBotWid()).resolves.toBe('351999000101@s.whatsapp.net');
    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      components: [
        {
          providerId: 'whatsmeow',
          ready: true,
          userWid: '351999000101@s.whatsapp.net'
        }
      ]
    });
  });

  it('reports the stored whatsmeow display name from the start health response', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      providerId: 'whatsmeow',
      ready: true,
      connected: true,
      userJid: '351999000101:25@s.whatsapp.net',
      displayName: profileName
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const onReady = vi.fn();

    await adapter.start({ onReady });

    expect(onReady).toHaveBeenCalledWith('351999000101@s.whatsapp.net', { displayName: profileName });
  });

  it('selects the intended account when starting against a shared device store', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      providerId: 'whatsmeow', ready: false, connected: true
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false, fetchImpl, expectedAccountPhoneNumber: '+351 900 000 002'
    });
    try {
      await adapter.start({});
      expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/start', expect.objectContaining({
        body: JSON.stringify({ emitQr: true, accountPhoneNumber: '351900000002' })
      }));
    } finally {
      await adapter.stop();
    }
  });

  it('requests a fresh device for anonymous QR linking without resetting other credentials', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      providerId: 'whatsmeow', ready: false, connected: true
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false, fetchImpl, createNewDevice: true
    });
    try {
      await adapter.start({});
      expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/start', expect.objectContaining({
        body: JSON.stringify({ emitQr: true, createNewDevice: true })
      }));
    } finally {
      await adapter.stop();
    }
  });

  it('requests one fresh auth reset when a primary relinker starts', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      providerId: 'whatsmeow',
      ready: false,
      connected: true
    }));
    const adapter = new WhatsmeowRpcAdapter({
      ...config(),
      WA_PAIRING_PHONE_NUMBER: '351999000101',
      WA_WHATSMEOW_RESET_AUTH_ON_START: true
    }, { spawnDaemon: false, fetchImpl });

    await adapter.start({});

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/start', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        emitQr: true,
        resetAuth: true,
        resetPhoneNumber: '351999000101'
      })
    }));
  });

  it('connects the event stream before starting the Whatsmeow client', async () => {
    const calls: string[] = [];
    let resolveEventStream: ((response: Response) => void) | undefined;
    const eventStream = new Promise<Response>((resolve) => {
      resolveEventStream = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const path = String(input);
      if (path.endsWith('/v1/events')) {
        calls.push('events');
        return eventStream;
      }
      if (path.endsWith('/v1/start')) {
        calls.push('start');
      }
      return jsonResponse({
        providerId: 'whatsmeow',
        ready: true,
        connected: true,
        userJid: '351999000101@s.whatsapp.net'
      });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    const started = adapter.start({});
    await vi.waitFor(() => expect(calls).toContain('events'));
    expect(calls).not.toContain('start');

    resolveEventStream?.(sseResponse([]));
    await started;
    expect(calls.indexOf('events')).toBeLessThan(calls.indexOf('start'));
    await adapter.stop();
  });

  it('waits for an active event handler before stopping the daemon', async () => {
    let releaseHandler: (() => void) | undefined;
    const handlerBlocked = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const calls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const requestPath = String(input);
      if (requestPath.endsWith('/v1/events')) {
        return sseResponse([{
          type: 'message',
          at: '2026-07-15T12:00:00.000Z',
          sourceEventId: 'false_group@g.us_msg-drain_member@lid',
          messageKind: 'content',
          normalizedMessage: rpcMessage({ id: 'false_group@g.us_msg-drain_member@lid' })
        }]);
      }
      if (requestPath.endsWith('/v1/stop')) {
        calls.push('stop');
      }
      return jsonResponse({
        providerId: 'whatsmeow',
        ready: true,
        connected: true,
        userJid: 'bot@s.whatsapp.net'
      });
    });
    const onMessage = vi.fn(async () => {
      calls.push('handler-started');
      await handlerBlocked;
      calls.push('handler-finished');
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await adapter.start({ onMessage });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));

    let stopped = false;
    const stopping = adapter.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stopped).toBe(false);
    expect(calls).not.toContain('stop');

    releaseHandler?.();
    await stopping;
    expect(calls).toEqual(['handler-started', 'handler-finished', 'stop']);
  });

  it('allows an event handler to stop the adapter without awaiting itself', async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const eventStream = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      }
    }), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    });
    const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/v1/events')
      ? eventStream
      : jsonResponse({ providerId: 'whatsmeow', ready: false, connected: true }));
    let adapter: WhatsmeowRpcAdapter;
    let resolveHandler: (() => void) | undefined;
    const handlerCompleted = new Promise<void>((resolve) => {
      resolveHandler = resolve;
    });
    const onReady = vi.fn(async () => {
      await adapter.stop();
      resolveHandler?.();
    });
    adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await adapter.start({ onReady });

    streamController?.enqueue(encoder.encode(`data: ${JSON.stringify({
      type: 'ready',
      at: '2026-07-15T12:00:00.000Z',
      botWid: 'bot@s.whatsapp.net'
    })}\n\n`));
    await withTimeout(handlerCompleted, 2_000, 'Event handler deadlocked while stopping the adapter.');

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/stop',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('reports the stored whatsmeow display name from ready events', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const onReady = vi.fn();

    (adapter as unknown as { handlers: { onReady: typeof onReady } }).handlers = { onReady };
    await (adapter as unknown as {
      handleEvent(event: unknown): Promise<void>;
    }).handleEvent({
      type: 'ready',
      at: '2026-07-15T12:00:00.000Z',
      botWid: '351999000101:25@s.whatsapp.net',
      displayName: profileName
    });

    expect(onReady).toHaveBeenCalledWith('351999000101@s.whatsapp.net', { displayName: profileName });
  });

  it('returns pairing codes from the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ code: 'ABCD1234' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.requestPairingCode('+351 999 000 111', true)).resolves.toMatchObject({
      code: 'ABCD1234',
      upstreamAccepted: true,
      acceptanceSource: 'whatsmeow-rpc:/v1/pairing-code'
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/pairing-code', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        phoneNumber: '351999000111',
        showNotification: true
      })
    }));
  });

  it('treats unpair on an unpaired daemon as a no-op', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/v1/health')) {
        return jsonResponse({
          providerId: 'whatsmeow',
          ready: false,
          connected: true
        });
      }
      return jsonResponse({});
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.unpair()).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/health', expect.objectContaining({
      method: 'GET'
    }));
  });

  it('reports inbox ingestion failure independently of transport readiness', async () => {
    const adapter = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({
        providerId: 'whatsmeow', ready: true, connected: true,
        userJid: 'bot@s.whatsapp.net', ingestionHealthy: false,
        ingestionFailureCount: 1, lastIngestionFailureAt: '2026-09-24T20:25:00Z'
      }))
    });
    const status = await adapter.getTransportStatus();
    expect(status.components[0]).toMatchObject({
      ready: true,
      ingestion: { healthy: false, failureCount: 1, lastFailureAt: '2026-09-24T20:25:00Z' }
    });
  });

  it('sends text with quote and mention context through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'true_group@g.us_reply_bot@lid',
      remoteChatId: 'group@g.us',
      addressMode: 'direct'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendText('group@g.us', 'hello', {
      idempotencyKey: 'flow:session-1:step-2',
      quotePolicy: requiredQuotePolicy('false_group@g.us_quoted_member@lid'),
      mentionedWids: ['member@lid'],
      mentionAll: true,
      groupMentions: [{ groupJid: '789@g.us', groupSubject: 'Walks' }],
      waitForServerAck: true,
      notAfter: new Date('2026-08-10T10:00:00.000Z'),
      requestTimeoutMs: 2_500
    })).resolves.toMatchObject({
      messageId: 'true_group@g.us_reply_bot@lid',
      ack: 1
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/text', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: 'group@g.us',
        text: 'hello',
        idempotencyKey: 'flow:session-1:step-2',
        quotedMessageId: 'false_group@g.us_quoted_member@lid',
        quoteRequired: true,
        mentionedWids: ['member@lid'],
      mentionAll: true,
      groupMentions: [{ groupJid: '789@g.us', groupSubject: 'Walks' }],
        notAfter: '2026-08-10T10:00:00.000Z'
      })
    }));
  });

  it('passes the native URL preview only on its text chunk while preserving quotes and stable keys', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'true_123@lid_reply', remoteChatId: '123@lid', addressMode: 'direct' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const url = 'https://chatarchive.topomare.pt';
    await adapter.sendText('123@lid', `${'A'.repeat(3490)}\n\n${url}`, {
      idempotencyKey: 'notice', quotePolicy: requiredQuotePolicy('true_123@lid_question'),
      urlPreview: { url, title: 'Archive', description: 'Your history' }
    });
    const sends = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/v1/send/text')).map(([, init]) => JSON.parse(String(init?.body)));
    expect(sends).toHaveLength(2);
    expect(sends[0].urlPreview).toBeUndefined();
    expect(sends[1]).toMatchObject({ urlPreview: { url, title: 'Archive', description: 'Your history' }, quotedMessageId: 'true_123@lid_question', quoteRequired: true });
    expect(sends[0].idempotencyKey).not.toBe(sends[1].idempotencyKey);
  });

  it('passes an OTP quote body to the daemon with its required message id', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'true_123@lid_reply', remoteChatId: '123@lid', addressMode: 'direct'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await adapter.sendText('123@lid', 'Explanation', {
      quotePolicy: requiredQuotePolicy('true_123@lid_code-id'), quotedMessageText: '56612617'
    });

    const body = JSON.parse(String((fetchImpl.mock.calls[0]?.[1] as RequestInit)?.body));
    expect(body).toMatchObject({
      quotedMessageId: 'true_123@lid_code-id', quoteRequired: true, quotedMessageText: '56612617'
    });
  });

  it('sends numbered polls through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'true_group@g.us_poll_bot@lid',
      remoteChatId: 'group@g.us',
      addressMode: 'direct',
      acceptedAt: '2026-08-10T09:30:00.000Z'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendPoll('group@g.us', 'Pick one', ['Alpha', '2) Beta'], {
      idempotencyKey: 'flow-step:session-1:choice-1:poll:0',
      historyHoldOwner: 'official.poll-assistant',
      notAfter: new Date('2026-08-10T10:00:00.000Z'),
      allowMultipleAnswers: true
    })).resolves.toMatchObject({
      messageId: 'true_group@g.us_poll_bot@lid',
      acceptedAt: '2026-08-10T09:30:00.000Z'
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/poll', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: 'group@g.us',
        question: 'Pick one',
        options: ['1) Alpha', '2) Beta'],
        idempotencyKey: 'flow-step:session-1:choice-1:poll:0',
        historyHoldOwner: 'official.poll-assistant',
        notAfter: '2026-08-10T10:00:00.000Z',
        allowMultipleAnswers: true
      })
    }));
  });

  it('sends device-qualified private poll recipients exactly as supplied', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/send/poll')) {
        return jsonResponse({
          messageId: 'true_100000000000001:12@lid_poll_bot@lid',
          remoteChatId: '100000000000001:12@lid',
          addressMode: 'lid'
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendPoll(
      '100000000000001:12@lid',
      'Choose a location',
      ['Merlin, Budapest', 'Merlin, Ontario']
    )).resolves.toMatchObject({
      messageId: 'true_100000000000001:12@lid_poll_bot@lid',
      remoteChatId: '100000000000001:12@lid',
      addressMode: 'lid',
      deliveryChatId: '100000000000001:12@lid',
      attempts: [expect.objectContaining({
        addressMode: 'lid',
        chatId: '100000000000001:12@lid'
      })]
    });

    expect(fetchImpl).not.toHaveBeenCalledWith(
      expect.stringContaining('/v1/contact-aliases?'),
      expect.anything()
    );
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/poll', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: '100000000000001:12@lid',
        question: 'Choose a location',
        options: ['1) Merlin, Budapest', '2) Merlin, Ontario'],
        allowMultipleAnswers: false
      })
    }));
  });

  it('pins poll delivery to the authoritative remote and verifies the daemon response', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/send/poll')) {
        return jsonResponse({
          messageId: 'true_100000000000001@lid_poll_bot@lid',
          remoteChatId: '100000000000001@lid'
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendPoll('100000000000001@lid', 'Choose', ['Yes', 'No'], {
      requiredRemoteChatId: '100000000000001@lid'
    })).resolves.toMatchObject({
      remoteChatId: '100000000000001@lid',
      deliveryChatId: '100000000000001@lid'
    });
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/poll', expect.objectContaining({
      body: JSON.stringify({
        chatId: '100000000000001@lid',
        question: 'Choose',
        options: ['1) Yes', '2) No'],
        allowMultipleAnswers: false
      })
    }));
  });

  it('does not try an alternate private address after an unknown send outcome', async () => {
    let sendAttempts = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/v1/contact-aliases?')) {
        return jsonResponse(['351900000001@c.us', '100000000000001@lid']);
      }
      if (url.endsWith('/v1/send/poll')) {
        sendAttempts += 1;
        throw new TypeError('connection reset after request write');
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendPoll('100000000000001@lid', 'Choose', ['Yes', 'No'])).rejects.toMatchObject({
      name: 'TransportDeliveryError',
      certainty: 'unknown',
      code: 'delivery_unknown'
    } satisfies Partial<TransportDeliveryError>);
    expect(sendAttempts).toBe(1);
  });

  it('classifies exhausted pre-send private-address rejections for safe fallback', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/v1/contact-aliases?')) {
        return jsonResponse(['351900000001@c.us', '100000000000001@lid']);
      }
      return jsonResponse({ message: 'recipient address rejected' }, 400);
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    try {
      await adapter.sendPoll('100000000000001@lid', 'Choose', ['Yes', 'No']);
      throw new Error('expected sendPoll to reject');
    } catch (error) {
      expect(isPrivateAddressUnavailableTransportError(error)).toBe(true);
    }
  });

  it('never reclassifies daemon poll validation as a private-address failure', async () => {
    let sendAttempts = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/v1/contact-aliases?')) {
        return jsonResponse(['351900000001@c.us', '100000000000001@lid']);
      }
      sendAttempts += 1;
      return jsonResponse({
        code: 'poll_content_invalid',
        message: 'poll option exceeds the canonical limit'
      }, 400);
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendPoll('100000000000001@lid', 'Choose', ['Yes', 'No'])).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'poll_content_invalid'
    });
    expect(sendAttempts).toBe(1);
  });

  it('preserves provider send-constraint and unresolved-receipt certainty', async () => {
    const expired = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({
        code: 'send_constraint_expired',
        message: 'poll send deadline expired'
      }, 409))
    });
    await expect(expired.sendPoll('group@g.us', 'Choose', ['Yes', 'No']))
      .rejects.toMatchObject({ certainty: 'not_sent', code: 'send_constraint_expired' });

    const unresolved = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({
        code: 'delivery_outcome_unknown',
        message: 'receipt remains unresolved'
      }, 409))
    });
    await expect(unresolved.sendPoll('group@g.us', 'Choose', ['Yes', 'No']))
      .rejects.toMatchObject({ certainty: 'unknown', code: 'delivery_unknown' });

    const fenced = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({
        code: 'history_hold_owner_fenced',
        message: 'poll history owner is inactive'
      }, 409))
    });
    await expect(fenced.sendPoll('group@g.us', 'Choose', ['Yes', 'No'], {
      idempotencyKey: 'poll-key',
      historyHoldOwner: 'official.poll-assistant'
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'history_hold_owner_fenced'
    });

    const released = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({
        code: 'poll_receipt_released',
        message: 'poll receipt was durably released'
      }, 409))
    });
    await expect(released.sendPoll('group@g.us', 'Choose', ['Yes', 'No'], {
      idempotencyKey: 'poll-key',
      historyHoldOwner: 'official.poll-assistant'
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'poll_receipt_released'
    });
  });

  it('reads authoritative idempotent poll receipts without sending', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      status: 'found',
      providerId: 'whatsmeow',
      messageId: 'true_group@g.us_poll_bot@lid',
      remoteChatId: 'group@g.us',
      acceptedAt: '2026-08-10T09:30:00.000Z'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getPollSendReceipt?.('group@g.us', 'poll-key', {
      requiredProviderId: 'whatsmeow'
    })).resolves.toMatchObject({
      status: 'found',
      providerId: 'whatsmeow',
      acceptedAt: '2026-08-10T09:30:00.000Z'
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/send/poll/receipt?chatId=group%40g.us&idempotencyKey=poll-key',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('releases an owned authoritative poll receipt without sending', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/v1/health')
      ? jsonResponse({ providerId: 'whatsmeow', ready: false, connected: false })
      : jsonResponse({ released: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.releasePollSendReceipt?.(
      'group@g.us',
      'poll-key',
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    )).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/send/poll/receipt?chatId=group%40g.us&idempotencyKey=poll-key&historyHoldOwner=official.poll-assistant',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('releases all authoritative poll receipts owned by one plugin', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/v1/health')
      ? jsonResponse({ providerId: 'whatsmeow', ready: false, connected: false })
      : jsonResponse({ released: 3 }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.releasePollSendReceiptsByOwner?.(
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    )).resolves.toBe(3);
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/send/poll/receipts?historyHoldOwner=official.poll-assistant',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('reactivates an explicitly installed poll history owner', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/v1/health')
      ? jsonResponse({ providerId: 'whatsmeow', ready: false, connected: false })
      : jsonResponse({ reactivated: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.reactivatePollSendHistoryOwner?.(
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    )).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/send/poll/history-owner/reactivate',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ historyHoldOwner: 'official.poll-assistant' })
      })
    );
  });

  it('allows owner-wide poll store maintenance while the daemon is not paired', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/health')) {
        return jsonResponse({ providerId: 'whatsmeow', ready: false, connected: true });
      }
      if (url.includes('/v1/send/poll/receipts?')) {
        return jsonResponse({ released: 2 });
      }
      if (url.endsWith('/v1/send/poll/history-owner/reactivate')) {
        return jsonResponse({ reactivated: true });
      }
      return jsonResponse({});
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await adapter.getTransportStatus();

    await expect(adapter.releasePollSendReceiptsByOwner?.(
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    )).resolves.toBe(2);
    await expect(adapter.reactivatePollSendHistoryOwner?.(
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    )).resolves.toBe(true);
    await expect(adapter.sendText('user@c.us', 'still gated'))
      .rejects.toBeInstanceOf(TransportProviderUnavailableError);
  });

  it('reads a provider-stamped participant snapshot for electorate capture', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      participants: [{ wid: 'member@lid', isAdmin: false, isSuperAdmin: false }],
      providerId: 'whatsmeow',
      observedAt: '2026-08-10T09:29:59.000Z',
      botWid: 'bot@lid',
      metadata: {
        chatId: 'group@g.us',
        linkedParent: 'community@g.us',
        isCommunity: false,
        isCommunityAnnounce: false,
        isHidden: true,
        metadataKeys: ['linkedParent', 'isHidden'],
        source: 'whatsmeow.GetGroupInfo'
      }
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getGroupParticipantSnapshot?.('group@g.us', {
      requiredProviderId: 'whatsmeow'
    })).resolves.toEqual({
      participants: [{ wid: 'member@lid', isAdmin: false, isSuperAdmin: false }],
      providerId: 'whatsmeow',
      observedAt: new Date('2026-08-10T09:29:59.000Z'),
      botWid: 'bot@lid',
      metadata: {
        chatId: 'group@g.us',
        linkedParent: 'community@g.us',
        isCommunity: false,
        isCommunityAnnounce: false,
        isHidden: true,
        metadataKeys: ['linkedParent', 'isHidden'],
        source: 'whatsmeow.GetGroupInfo'
      }
    });
  });

  it('routes direct group admin mutations through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.promoteParticipant('group@g.us', 'member@lid')).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/groups/participants/promote', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ chatId: 'group@g.us', participantWid: 'member@lid' })
    }));
  });

  it('reconciles group settings in one daemon-owned desired-state operation', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      changedFields: ['description', 'membership_approval'],
      unchangedFields: [
        'disappearing_messages',
        'info_admins_only',
        'messages_admins_only',
        'add_members_admins_only'
      ]
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl,
      nativeGroupMutationPolicy: () => ({ quietPeriodMs: 3_100, jitterMs: 700 })
    });
    const settings = {
      description: '',
      disappearingMessagesSeconds: 0,
      infoAdminsOnly: false,
      messagesAdminsOnly: false,
      addMembersAdminsOnly: false,
      membershipApproval: false
    };

    await expect(adapter.reconcileGroupSettings('group@g.us', settings)).resolves.toEqual({
      changedFields: ['description', 'membership_approval'],
      unchangedFields: [
        'disappearing_messages',
        'info_admins_only',
        'messages_admins_only',
        'add_members_admins_only'
      ]
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/groups/settings/reconcile',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          chatId: 'group@g.us',
          settings,
          nativeMutationPacing: { quietPeriodMs: 3_100, jitterMs: 700 }
        })
      })
    );
  });

  it('preserves the direct group-setting RPC endpoint contracts', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.setGroupDescription('group@g.us', '')).resolves.toBeUndefined();
    await expect(adapter.setGroupDisappearingMessages('group@g.us', 0)).resolves.toBeUndefined();
    await expect(adapter.setGroupInfoAdminsOnly('group@g.us', false)).resolves.toBeUndefined();
    await expect(adapter.setGroupMessagesAdminsOnly('group@g.us', false)).resolves.toBeUndefined();
    await expect(adapter.setGroupAddMembersAdminsOnly('group@g.us', false)).resolves.toBeUndefined();
    await expect(adapter.setGroupInviteLinkAdminsOnly('group@g.us', true)).resolves.toBeUndefined();
    await expect(adapter.setGroupMembershipApprovalMode('group@g.us', false)).resolves.toBeUndefined();

    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.body])).toEqual([
      ['http://127.0.0.1:32145/v1/groups/description', JSON.stringify({ chatId: 'group@g.us', text: '' })],
      [
        'http://127.0.0.1:32145/v1/groups/disappearing-messages',
        JSON.stringify({ chatId: 'group@g.us', durationSeconds: 0 })
      ],
      [
        'http://127.0.0.1:32145/v1/groups/info-admins-only',
        JSON.stringify({ chatId: 'group@g.us', enabled: false })
      ],
      [
        'http://127.0.0.1:32145/v1/groups/messages-admins-only',
        JSON.stringify({ chatId: 'group@g.us', enabled: false })
      ],
      [
        'http://127.0.0.1:32145/v1/groups/add-members-admins-only',
        JSON.stringify({ chatId: 'group@g.us', enabled: false })
      ],
      [
        'http://127.0.0.1:32145/v1/groups/invite-link-admins-only',
        JSON.stringify({ chatId: 'group@g.us', enabled: true })
      ],
      [
        'http://127.0.0.1:32145/v1/groups/membership-approval',
        JSON.stringify({ chatId: 'group@g.us', enabled: false })
      ]
    ]);
  });

  it('reports a privacy-blocked participant as invited instead of added', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      participantWid: 'member@lid',
      statusCode: 403,
      message: 'Participant privacy settings require a private group invitation.',
      isInviteV4Sent: true
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.addParticipant('group@g.us', 'member@lid')).resolves.toEqual({
      participantWid: 'member@lid',
      status: 'invited',
      statusCode: 403,
      message: 'Participant privacy settings require a private group invitation.',
      isInviteV4Sent: true
    });
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/groups/participants/add', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: 'group@g.us',
        participantWid: 'member@lid',
        autoSendInviteV4: true,
        nativeMutationPacing: { quietPeriodMs: 2_000, jitterMs: 500 }
      })
    }));
  });

  it('rejects a participant error when no invitation was sent', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      participantWid: 'member@lid',
      statusCode: 404,
      message: 'Participant is not registered on WhatsApp.',
      isInviteV4Sent: false
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.addParticipant('group@g.us', 'member@lid')).rejects.toThrow(
      'Participant is not registered on WhatsApp.'
    );
  });

  it('normalizes a participant result-row 429 without parsing its message', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      participantWid: 'member@lid',
      statusCode: 429,
      message: 'opaque provider rejection',
      isInviteV4Sent: false
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.addParticipant('group@g.us', 'member@lid')).rejects.toMatchObject({
      name: 'TransportRateLimitError',
      code: 'rate_overlimit',
      statusCode: 429,
      providerId: 'whatsmeow',
      method: 'addParticipant',
      source: 'provider',
      outcome: 'rejected'
    } satisfies Partial<TransportRateLimitError>);
  });

  it.each([
    ['addParticipant', (adapter: WhatsmeowRpcAdapter) => adapter.addParticipant('group@g.us', 'member@lid')],
    ['removeParticipant', (adapter: WhatsmeowRpcAdapter) => adapter.removeParticipant('group@g.us', 'member@lid')],
    ['promoteParticipant', (adapter: WhatsmeowRpcAdapter) => adapter.promoteParticipant('group@g.us', 'member@lid')],
    ['demoteParticipant', (adapter: WhatsmeowRpcAdapter) => adapter.demoteParticipant('group@g.us', 'member@lid')],
    ['approveMembershipRequest', (adapter: WhatsmeowRpcAdapter) => adapter.approveMembershipRequest('group@g.us', 'member@lid')],
    ['rejectMembershipRequest', (adapter: WhatsmeowRpcAdapter) => adapter.rejectMembershipRequest('group@g.us', 'member@lid')]
  ] as const)('normalizes structured HTTP 429 for %s', async (method, invoke) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      code: 'rate_overlimit',
      message: 'opaque provider rejection',
      outcome: 'rejected',
      retryAfterMs: 1250
    }, 429));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(invoke(adapter)).rejects.toMatchObject({
      name: 'TransportRateLimitError',
      code: 'rate_overlimit',
      statusCode: 429,
      providerId: 'whatsmeow',
      method,
      source: 'provider',
      outcome: 'rejected',
      retryAfterMs: 1250
    } satisfies Partial<TransportRateLimitError>);
  });

  it('keeps a typed create-group throttle discoverable through an Error cause chain', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      code: 'rate_overlimit',
      message: 'opaque provider rejection',
      outcome: 'not-a-valid-outcome'
    }, 429));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const error = await adapter.createGroup('Group', []).catch((cause: unknown) => (
      new Error('domain wrapper', { cause })
    ));

    expect(findTransportRateLimitError(error)).toMatchObject({
      providerId: 'whatsmeow',
      method: 'createGroup',
      outcome: 'unknown'
    });
  });

  it.each(['unknown', 'rejected'] as const)(
    'normalizes required-creator rate limits with durable %s outcome truth',
    async (outcome) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
        code: 'rate_overlimit',
        message: 'opaque provider rejection',
        outcome
      }, 429));
      const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

      await expect(adapter.addRequiredGroupCreatorOnce(
        'child@g.us',
        'identity-123',
        '100000000000001@lid',
        'community-subgroup-required-creator:v1:key',
        'one-use token'
      )).rejects.toMatchObject({
        name: 'TransportRateLimitError',
        providerId: 'whatsmeow',
        method: 'addRequiredGroupCreatorOnce',
        outcome
      } satisfies Partial<TransportRateLimitError>);
    }
  );

  it('claims and executes the durable required-creator operation with exact credentials', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/groups/required-creator/claim')) {
        return jsonResponse({
          status: 'claimed_pre_execute',
          creatorIdentityId: 'identity-123',
          providerWid: '100000000000001@lid',
          claimToken: 'one-use token'
        });
      }
      return jsonResponse({
        creatorIdentityId: 'identity-123',
        providerWid: '100000000000001@lid',
        providerObservation: REQUIRED_CREATOR_PROVIDER_OBSERVATION,
        status: 'invited',
        statusCode: 403,
        message: 'private invitation sent',
        actionReason: 'privacy_restriction',
        inviteDeliveryStatus: 'sent',
        isInviteV4Sent: true,
        replayed: false
      });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const idempotencyKey = 'community-subgroup-required-creator:v1:exact key';

    await expect(adapter.claimRequiredGroupCreatorAdd(
      'child@g.us',
      REQUIRED_CREATOR_EVIDENCE,
      idempotencyKey,
      'create_or_rearm'
    )).resolves.toEqual({
      status: 'claimed_pre_execute',
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      claimToken: 'one-use token'
    });
    await expect(adapter.addRequiredGroupCreatorOnce(
      'child@g.us',
      'identity-123',
      '100000000000001@lid',
      idempotencyKey,
      'one-use token'
    )).resolves.toEqual({
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      providerObservation: REQUIRED_CREATOR_PROVIDER_OBSERVATION,
      status: 'invited',
      statusCode: 403,
      message: 'private invitation sent',
      actionReason: 'privacy_restriction',
      inviteDeliveryStatus: 'sent',
      isInviteV4Sent: true,
      replayed: false
    });

    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:32145/v1/groups/required-creator/claim',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          chatId: 'child@g.us',
          creatorIdentityId: 'identity-123',
          providerWid: '100000000000001@lid',
          idempotencyKey,
          mode: 'create_or_rearm'
        })
      })
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:32145/v1/groups/required-creator/add-once',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          chatId: 'child@g.us',
          creatorIdentityId: 'identity-123',
          providerWid: '100000000000001@lid',
          idempotencyKey,
          claimToken: 'one-use token',
          nativeMutationPacing: { quietPeriodMs: 2_000, jitterMs: 500 }
        })
      })
    );
  });

  it('rejects mutated creator evidence before issuing a receipt claim', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const mutatedEvidence = {
      ...REQUIRED_CREATOR_EVIDENCE,
      targets: {
        ...REQUIRED_CREATOR_EVIDENCE.targets,
        storageJid: '118000720031769@lid'
      }
    };

    await expect(adapter.claimRequiredGroupCreatorAdd(
      'child@g.us',
      mutatedEvidence,
      'community-subgroup-required-creator:v1:key',
      'rearm_existing_only'
    )).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('preserves tokenless executing ambiguity and its frozen provider principal', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      status: 'executing_ambiguous',
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      message: 'execution fence crossed'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.claimRequiredGroupCreatorAdd(
      'child@g.us',
      REQUIRED_CREATOR_EVIDENCE,
      'community-subgroup-required-creator:v1:key',
      'rearm_existing_only'
    )).resolves.toEqual({
      status: 'executing_ambiguous',
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      message: 'execution fence crossed'
    });
  });

  it('returns an absent recovery-only receipt without inventing a provider principal', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ status: 'absent' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.claimRequiredGroupCreatorAdd(
      'child@g.us',
      REQUIRED_CREATOR_EVIDENCE,
      'community-subgroup-required-creator:v1:key',
      'rearm_existing_only'
    )).resolves.toEqual({ status: 'absent' });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/groups/required-creator/claim',
      expect.objectContaining({
        body: JSON.stringify({
          chatId: 'child@g.us',
          creatorIdentityId: 'identity-123',
          providerWid: '100000000000001@lid',
          idempotencyKey: 'community-subgroup-required-creator:v1:key',
          mode: 'rearm_existing_only'
        })
      })
    );
  });

  it.each([
    {
      actionReason: 'privacy_restriction' as const,
      inviteDeliveryStatus: 'failed_before_send' as const,
      message: 'privacy restriction was explicit; invitation failed before send'
    },
    {
      actionReason: 'privacy_restriction' as const,
      inviteDeliveryStatus: 'outcome_uncertain' as const,
      message: 'privacy restriction was explicit; invitation delivery is unconfirmed'
    },
    {
      actionReason: 'provider_rejection' as const,
      inviteDeliveryStatus: undefined,
      message: 'provider rejected the row without invite-v4 evidence'
    }
  ])('normalizes structured required-creator action truth: $actionReason', async (outcome) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      providerObservation: REQUIRED_CREATOR_PROVIDER_OBSERVATION,
      status: 'action_required',
      statusCode: 403,
      message: outcome.message,
      actionReason: outcome.actionReason,
      ...(outcome.inviteDeliveryStatus
        ? { inviteDeliveryStatus: outcome.inviteDeliveryStatus }
        : {}),
      isInviteV4Sent: false,
      replayed: false
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.addRequiredGroupCreatorOnce(
      'child@g.us',
      'identity-123',
      '100000000000001@lid',
      'community-subgroup-required-creator:v1:key',
      'one-use token'
    )).resolves.toMatchObject({
      status: 'action_required',
      actionReason: outcome.actionReason,
      ...(outcome.inviteDeliveryStatus
        ? { inviteDeliveryStatus: outcome.inviteDeliveryStatus }
        : {})
    });
  });

  it('rejects the obsolete generic invite-delivery failure instead of guessing its certainty', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      providerObservation: REQUIRED_CREATOR_PROVIDER_OBSERVATION,
      status: 'action_required',
      statusCode: 403,
      actionReason: 'privacy_restriction',
      inviteDeliveryStatus: 'failed',
      isInviteV4Sent: false,
      replayed: false
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.addRequiredGroupCreatorOnce(
      'child@g.us',
      'identity-123',
      '100000000000001@lid',
      'community-subgroup-required-creator:v1:key',
      'one-use token'
    )).rejects.toThrow('invalid required-creator receipt result');
  });

  it('preserves an unexpected single provider row without inferring identity aliases', async () => {
    const providerObservation = {
      jid: '94467279667268@lid',
      phoneNumber: '351900000001@s.whatsapp.net',
      lid: '94467279667268@lid'
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      providerObservation,
      status: 'invited',
      statusCode: 403,
      actionReason: 'privacy_restriction',
      inviteDeliveryStatus: 'sent',
      isInviteV4Sent: true,
      replayed: true
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.addRequiredGroupCreatorOnce(
      'child@g.us',
      'identity-123',
      '100000000000001@lid',
      'community-subgroup-required-creator:v1:key',
      'one-use token'
    )).resolves.toMatchObject({ providerObservation });
  });

  it.each(['invited', 'action_required'] as const)(
    'rejects %s receipt truth without its mandatory provider row',
    async (status) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
        creatorIdentityId: 'identity-123',
        providerWid: '100000000000001@lid',
        status,
        statusCode: 403,
        actionReason: 'privacy_restriction',
        inviteDeliveryStatus: status === 'invited' ? 'sent' : 'failed_before_send',
        isInviteV4Sent: status === 'invited',
        replayed: true
      }));
      const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

      await expect(adapter.addRequiredGroupCreatorOnce(
        'child@g.us',
        'identity-123',
        '100000000000001@lid',
        'community-subgroup-required-creator:v1:key',
        'one-use token'
      )).rejects.toThrow('invalid required-creator receipt result');
    }
  );

  it('rejects a completed receipt whose result does not match its frozen principal', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      status: 'completed',
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      result: {
        creatorIdentityId: 'identity-123',
        providerWid: 'creator@s.whatsapp.net',
        status: 'added',
        isInviteV4Sent: false,
        replayed: true
      }
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.claimRequiredGroupCreatorAdd(
      'child@g.us',
      REQUIRED_CREATOR_EVIDENCE,
      'community-subgroup-required-creator:v1:key',
      'rearm_existing_only'
    )).rejects.toThrow('mismatched principal');
  });

  it('deletes messages through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.deleteMessage('false_group@g.us_msg-1_member@lid')).resolves.toEqual({
      status: 'submitted',
      provider: 'whatsmeow'
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/messages/delete', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ messageId: 'false_group@g.us_msg-1_member@lid' })
    }));
  });

  it('marks a message read through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const messageId = 'false_group@g.us_msg-1_member@lid';
    const readAt = new Date('2026-10-04T10:11:12.345Z');

    await expect(adapter.markMessageRead(messageId, readAt)).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/messages/read', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ messageId, readAt: '2026-10-04T10:11:12.345Z' })
    }));
  });

  it('edits an existing message through whatsmeow with the rendered mention metadata', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const messageId = 'true_group@g.us_original';
    await adapter.editMessage(messageId, 'Closed: @351900000001', { mentionedWids: ['351900000001@s.whatsapp.net'] });
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/messages/edit', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ messageId, text: 'Closed: @351900000001', mentionedWids: ['351900000001@s.whatsapp.net'] })
    }));
  });

  it('passes the core caption-edit option through the adapter', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const messageId = 'true_group@g.us_image';
    await adapter.editMessage(messageId, 'Updated caption', { editCaption: true });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:32145/v1/messages/edit', expect.objectContaining({
      body: JSON.stringify({ messageId, text: 'Updated caption', editCaption: true })
    }));
  });

  it('pins and unpins messages through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const messageId = 'false_group@g.us_AC2B0224262DC714EF515FEBBE786FEE_351900000001@s.whatsapp.net';

    await expect(adapter.pinMessage(messageId, 86_400)).resolves.toBeUndefined();
    await expect(adapter.unpinMessage(messageId)).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:32145/v1/messages/pin', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ messageId, durationSeconds: 86_400 })
    }));
    expect(fetchImpl).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:32145/v1/messages/unpin', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ messageId })
    }));
  });

  it.each(['star', 'unstar', 'pin-message', 'unpin-message', 'keep', 'unkeep'] as const)(
    'records the accepted %s receipt before returning success and reports a recording failure as unknown', async action => {
      const chatId = 'group@g.us';
      const messageId = 'false_group@g.us_stanza_123@lid';
      const at = '2026-12-19T12:00:00Z';
      const pinExpiresAt = '2026-12-20T12:00:00Z';
      const messageStar = { chatId, stanzaId: 'stanza', fromMe: false, starred: action === 'star', at };
      const notice = {
        type: 'message', messageKind: 'system', sourceEventId: 'accepted-action',
        normalizedMessage: {
          id: 'true_group@g.us_notice', chatId, fromMe: true, timestamp: at,
          type: action.includes('pin') ? 'pin_in_chat' : `${action}_in_chat`,
          body: 'Action notice', hasMedia: false, links: [], mentions: [], context: 'group',
          replyTo: { messageId },
          archive: { version: 1, disposition: 'semantic_system', ...(action === 'pin-message' ? { pinExpiresAt } : {}) }
        }
      };
      const starAction = action === 'star' || action === 'unstar';
      const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(starAction
        ? { completed: true, messageStar }
        : { ok: true, completed: true, notice }));
      const write = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const onMessageStar = vi.fn(async (_star: unknown) => write());
      const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl,
        chatStateObserver: { onMessageStar, onReceipts: vi.fn(), onGroupMessageSent: vi.fn(), onState: vi.fn() }
      });
      const onMessage = vi.fn(async (observation: TransportMessageObservation) => {
        await write();
        observation.archived = true;
      });
      Object.assign(adapter, { handlers: { onMessage } });
      const submit = () => {
        if (action === 'pin-message') return adapter.pinMessage(messageId, 86_400, { reportState: true });
        if (action === 'unpin-message') return adapter.unpinMessage(messageId, { reportState: true });
        return adapter.operateChat(chatId, { kind: 'message', action, messageId });
      };
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const stateWarning = 'WhatsApp accepted a message action but its state could not be recorded';
      const stateWarnings = () => warn.mock.calls.filter(([, message]) => message === stateWarning);
      try {
        let finishRecording!: () => void;
        write.mockReturnValueOnce(new Promise<void>(resolve => { finishRecording = resolve; }));
        const answered = vi.fn();
        const pending = submit().then(answered);
        await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
        expect(answered).not.toHaveBeenCalled();
        if (starAction) {
          expect(onMessageStar).toHaveBeenCalledWith(messageStar);
        } else {
          expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
            message: expect.objectContaining({
              replyTo: { messageId },
              archive: expect.objectContaining({
                sourceEventId: 'accepted-action', ...(action === 'pin-message' ? { pinExpiresAt } : {})
              })
            })
          }));
        }
        finishRecording();
        await pending;
        expect(answered).toHaveBeenCalledWith({ completed: true, state: 'recorded' });
        expect(stateWarnings()).toEqual([]);

        write.mockRejectedValueOnce(new Error('archive write failed'));
        await expect(submit()).resolves.toEqual({ completed: true, state: 'unknown' });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(stateWarnings()).toEqual([[{ action, error: expect.any(Error) }, stateWarning]]);
      } finally {
        warn.mockRestore();
      }
    }
  );

  it('acknowledges an accepted star even when a newer phone event was recorded first', async () => {
    const chatId = '123@lid';
    const messageStar = { chatId, stanzaId: 'stanza', fromMe: false, starred: true, at: '2026-12-19T12:00:00Z' };
    const phoneStar = { ...messageStar, starred: false, at: '2026-12-19T12:00:01Z' };
    let latest = messageStar;
    const onMessageStar = vi.fn(async (star: typeof messageStar) => {
      if (star.at > latest.at) latest = star;
    });
    const adapter = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        await onMessageStar(phoneStar);
        return jsonResponse({ completed: true, messageStar });
      }),
      chatStateObserver: { onMessageStar, onReceipts: vi.fn(), onGroupMessageSent: vi.fn(), onState: vi.fn() }
    });
    await expect(adapter.operateChat(chatId, { kind: 'message', action: 'star', messageId: `false_${chatId}_stanza` }))
      .resolves.toEqual({ completed: true, state: 'recorded' });
    expect(onMessageStar).toHaveBeenNthCalledWith(2, messageStar);
    expect(latest).toEqual(phoneStar);
  });

  it('creates only standalone groups through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      chatId: 'child@g.us',
      title: 'Child',
      participants: {
        'member@lid': {
          statusCode: 429,
          message: 'opaque provider rejection',
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      }
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl,
      nativeGroupMutationPolicy: () => ({ quietPeriodMs: 3_100, jitterMs: 700 })
    });

    const created = await adapter.createGroup('Child', ['member@lid'], {
      autoSendInviteV4: true,
      memberAddMode: true
    });
    expect(created).toMatchObject({ chatId: 'child@g.us' });
    expect(consumeTransportRateLimitObservation(created)).toMatchObject({
      providerId: 'whatsmeow',
      method: 'createGroup',
      outcome: 'rejected'
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/groups/create', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        title: 'Child',
        participantWids: ['member@lid'],
        autoSendInviteV4: true,
        memberAddMode: true,
        nativeMutationPacing: { quietPeriodMs: 3_100, jitterMs: 700 }
      })
    }));
  });

  it('preserves an explicit invite-send throttle as outcome unknown on a created group', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      chatId: 'child@g.us',
      title: 'Child',
      participants: {
        'member@lid': {
          statusCode: 429,
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      },
      rateLimitObservation: {
        code: 'rate_overlimit',
        outcome: 'unknown',
        message: 'opaque provider rejection'
      }
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    const created = await adapter.createGroup('Child', ['member@lid'], {
      autoSendInviteV4: true
    });

    expect(created).not.toHaveProperty('rateLimitObservation');
    expect(consumeTransportRateLimitObservation(created)).toMatchObject({
      providerId: 'whatsmeow',
      method: 'createGroup',
      outcome: 'unknown'
    });
  });

  it('preserves a created community when its secondary description mutation is throttled', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      chatId: 'community@g.us',
      title: 'Community',
      rateLimitObservation: {
        code: 'rate_overlimit',
        outcome: 'rejected',
        message: 'opaque provider rejection'
      }
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    const created = await adapter.createCommunity('Community', { description: 'Description' });

    expect(created).toEqual({ chatId: 'community@g.us', title: 'Community' });
    expect(consumeTransportRateLimitObservation(created)).toMatchObject({
      providerId: 'whatsmeow',
      method: 'createCommunity',
      outcome: 'rejected'
    });
  });

  it('uses native community and group endpoints and keeps the selected group and setting', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await adapter.deactivateCommunity('community@g.us');
    await adapter.setCommunityMemberAddEveryoneAllowed('community@g.us', true);
    await adapter.setCommunityGroupCreateEveryoneAllowed('community@g.us', false);
    await adapter.setGroupMemberTag('test@g.us', '');
    await adapter.setGroupReportToAdminMode('test@g.us', true);
    await adapter.setGroupHistoryShareMode('test@g.us', 'admin_share');
    expect(fetchImpl.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, JSON.parse(String(init?.body))])).toEqual([
      ['/v1/communities/deactivate', { chatId: 'community@g.us' }],
      ['/v1/groups/settings/native/community-member-add', { chatId: 'community@g.us', enabled: true }],
      ['/v1/groups/settings/native/community-group-create', { chatId: 'community@g.us', enabled: false }],
      ['/v1/groups/member-tag', { chatId: 'test@g.us', tag: '' }],
      ['/v1/groups/settings/native/report-to-admin', { chatId: 'test@g.us', enabled: true }],
      ['/v1/groups/settings/native/history-share', { chatId: 'test@g.us', mode: 'admin_share' }]
    ]);
  });

  it('allows the next provider to supply the chat list until a full native sync is available', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ ready: false, chats: [] }))
      .mockResolvedValueOnce(jsonResponse({ ready: true, chats: [{ chatId: 'test@g.us', context: 'group', lastMessageAt: '2026-12-04T00:00:00Z' }] }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.getKnownChats()).rejects.toThrow('complete linked-device chat list');
    await expect(adapter.getKnownChats()).resolves.toEqual([{ chatId: 'test@g.us', context: 'group', lastMessageAt: new Date('2026-12-04T00:00:00Z') }]);
  });

  it('reads archive recovery references from the local inbound record', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messages: [{ chatId: 'test@g.us', id: 'target', timestamp: '2026-12-04T00:00:01Z' }],
      nextCursor: '2026-12-04T00:00:01.123456Z/42'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const from = new Date('2026-12-04T00:00:00Z');
    const until = new Date('2026-12-04T00:01:00Z');
    const cursor = '2026-12-04T00:00:00.123456Z/32';
    await expect(adapter.getArchiveRecoveryMessages({ from: +from, until: +until, cursor })).resolves.toEqual({
      messages: [{ chatId: 'test@g.us', id: 'target', timestamp: new Date('2026-12-04T00:00:01Z') }],
      nextCursor: '2026-12-04T00:00:01.123456Z/42'
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/v1/messages/archive-recovery');
    expect(Object.fromEntries(url.searchParams)).toEqual({ from: from.toISOString(), until: until.toISOString(), cursor });
  });

  it('derives bounded compound RPC timeouts from every planned primitive mutation', () => {
    expect(nativeGroupMutationRequestTimeoutMs(
      { quietPeriodMs: 60_000, jitterMs: 10_000 },
      6
    )).toBe(450_000);
    expect(() => nativeGroupMutationRequestTimeoutMs(
      { quietPeriodMs: Number.MAX_SAFE_INTEGER, jitterMs: 10_000 },
      6
    )).toThrow('exceeds the supported bound');
  });

  describe('community and catalog operations through the protocol bridge', () => {
    const community = '120363000000000005@g.us';
    const child = '120363000000000009@g.us';
    const joinedHint = '120363411345804281@g.us';
    const botPn = '351900000009@s.whatsapp.net';
    const botLid = '100000000000009@lid';

    function communityWhatsApp() {
      const linkedParents = new Map<string, string>();
      const metadata = (jid: string) => ({
        id: jid,
        subject: jid === community ? 'Community' : 'Group',
        owner: botPn,
        ...(jid === community ? { isCommunity: true } : {}),
        ...(linkedParents.has(jid) ? { linkedParent: linkedParents.get(jid) } : {}),
        participants: [{ id: botPn, admin: 'superadmin' as const }]
      });
      const answer = async (node: ProtocolNode): Promise<ProtocolNode> => {
        const id = node.attrs.id ?? '';
        const operation = Array.isArray(node.content) ? node.content[0] : undefined;
        if (operation?.tag === 'query') return groupMetadataResultNode(id, metadata(node.attrs.to ?? ''));
        if (operation?.tag === 'sub_groups') {
          return {
            tag: 'iq', attrs: { id, type: 'result', from: node.attrs.to ?? '' },
            content: [{ tag: 'sub_groups', attrs: {}, content: [...linkedParents.entries()]
              .filter(([, parent]) => parent === node.attrs.to)
              .map(([jid]) => ({ tag: 'group', attrs: { id: jid.replace(/@g\.us$/, ''), subject: 'Group' } })) }]
          };
        }
        if (operation?.tag === 'links') {
          const linked = (operation.content as ProtocolNode[])[0]!;
          const group = (linked.content as ProtocolNode[])[0]!;
          linkedParents.set(group.attrs.jid!, node.attrs.to!);
          return { tag: 'iq', attrs: { id, type: 'result', from: node.attrs.to ?? '' }, content: [operation] };
        }
        if (operation?.tag === 'unlink') {
          const group = (operation.content as ProtocolNode[])[0]!;
          linkedParents.delete(group.attrs.jid!);
          return { tag: 'iq', attrs: { id, type: 'result', from: node.attrs.to ?? '' }, content: [operation] };
        }
        throw new Error(`unexpected stanza ${JSON.stringify(node)}`);
      };
      return { answer, linkedParents };
    }

    function adapterWith(daemon: FakeProtocolDaemon) {
      return new WhatsmeowRpcAdapter(config(), {
        spawnDaemon: false,
        fetchImpl: daemon.fetchImpl,
        identityAddresses: new IdentityAddressTestDouble([{
          wid: '351900000009@c.us',
          aliases: ['351900000009@c.us', botPn, botLid],
          deliveryChatId: botLid,
          identityId: 'identity:connected-bot'
        }])
      });
    }

    it('links and unlinks a community subgroup, keeping the mutation ledger in the daemon', async () => {
      const whatsapp = communityWhatsApp();
      const daemon = fakeProtocolDaemon({ answer: whatsapp.answer, lid: botLid });
      const adapter = adapterWith(daemon);

      await adapter.linkCommunityGroup(child, community);
      expect(whatsapp.linkedParents.get(child)).toBe(community);
      expect(daemon.sent.filter((node) => (node.content as ProtocolNode[] | undefined)?.[0]?.tag === 'links')).toHaveLength(1);
      // Every stanza went out as an iq the bridge accepts, with a request id the runtime chose.
      for (const wire of daemon.wire) {
        expect(Object.keys(wire.node.attrs).sort()).toEqual(expect.arrayContaining(['id', 'type', 'xmlns', 'to']));
        expect(wire.timeoutMs).toBeGreaterThan(0);
      }
      expect(daemon.ledgerWrites.length).toBeGreaterThan(0);
      expect(JSON.parse(daemon.state.ledgerPayload!)).toMatchObject({ version: expect.any(Number) });

      await adapter.unlinkCommunityGroup(child, community);
      expect(whatsapp.linkedParents.has(child)).toBe(false);
    });

    it('links with the connected account the daemon reports the platform way (number@c.us, device LID)', async () => {
      // The live daemon's /v1/health: platformUserWid (no device, c.us) and Store.LID with its device.
      const whatsapp = communityWhatsApp();
      const daemon = fakeProtocolDaemon({ answer: whatsapp.answer, userJid: '351900000009@c.us', lid: '100000000000009:4@lid' });
      const adapter = adapterWith(daemon);

      await expect(adapter.probeCommunitySubgroupLink(child, community)).resolves.toMatchObject({ blockers: [] });
      await adapter.linkCommunityGroup(child, community);
      expect(whatsapp.linkedParents.get(child)).toBe(community);
      await adapter.unlinkCommunityGroup(child, community);
      expect(whatsapp.linkedParents.has(child)).toBe(false);
    });

    it('refuses community operations until the daemon is paired, without sending a stanza', async () => {
      const daemon = fakeProtocolDaemon({ answer: communityWhatsApp().answer, ready: false });
      const adapter = adapterWith(daemon);

      await expect(adapter.linkCommunityGroup(child, community)).rejects.toBeInstanceOf(TransportProviderUnavailableError);
      await expect(adapter.listCommunityGroupSuggestions(community, joinedHint))
        .rejects.toBeInstanceOf(TransportProviderUnavailableError);
      expect(daemon.sent).toEqual([]);
    });

    it('lists and rejects community group suggestions through the bridge', async () => {
      const creator = '120363952630421@lid';
      let pending = true;
      const daemon = fakeProtocolDaemon({
        lid: botLid,
        answer: (node) => {
          const id = node.attrs.id ?? '';
          if (node.attrs.xmlns === 'w:mex') {
            return {
              tag: 'iq', attrs: { id, type: 'result' },
              content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data: { xwa2_group_query_by_id: {
                __typename: 'XWA2CommunityGroup', id: community,
                sub_group_suggestions: { edges: pending
                  ? [{ node: { id: child, creator: { id: creator }, subject: { value: 'Ignored' }, is_existing_group: true } }]
                  : [] }
              } } })) }]
            };
          }
          const action = (node.content as ProtocolNode[])[0]!;
          expect(action.tag).toBe('sub_group_suggestions_action');
          pending = false;
          return {
            tag: 'iq', attrs: { id, type: 'result', from: community },
            content: [{ tag: 'sub_group_suggestions_action', attrs: {}, content: [{ tag: 'reject', attrs: {}, content: [
              { tag: 'sub_group_suggestion', attrs: { jid: child, creator } }
            ] }] }]
          };
        }
      });
      const adapter = adapterWith(daemon);

      const suggestions = await adapter.listCommunityGroupSuggestions(community, joinedHint);
      expect(suggestions).toEqual([{ communityJid: community, childGroupJid: child, creatorJid: creator }]);
      await expect(adapter.rejectCommunityGroupSuggestion(suggestions[0]!, joinedHint)).resolves.toMatchObject({ status: expect.any(String) });
      expect(daemon.sent.map((node) => node.attrs.xmlns)).toContain('w:g2');
    });

    it('reads a business catalog page and the profile websites through the bridge', async () => {
      const shop = '351911111111@s.whatsapp.net';
      const daemon = fakeProtocolDaemon({
        answer: (node) => {
          const id = node.attrs.id ?? '';
          if (node.attrs.xmlns === 'w:biz:catalog') {
            return { tag: 'iq', attrs: { id, type: 'result' }, content: [{ tag: 'product_catalog', attrs: {}, content: [
              { tag: 'product', attrs: { is_hidden: 'false' }, content: [
                { tag: 'id', attrs: {}, content: Buffer.from('p1') },
                { tag: 'name', attrs: {}, content: Buffer.from('Cake') },
                { tag: 'url', attrs: {}, content: Buffer.from('https://example.invalid/cake') }
              ] },
              { tag: 'product', attrs: { is_hidden: 'true' }, content: [{ tag: 'id', attrs: {}, content: Buffer.from('p2') }] },
              { tag: 'paging', attrs: {}, content: [{ tag: 'after', attrs: {}, content: 'cursor-2' }] }
            ] }] };
          }
          expect(node.attrs.xmlns).toBe('w:biz');
          return { tag: 'iq', attrs: { id, type: 'result' }, content: [{ tag: 'business_profile', attrs: {}, content: [
            { tag: 'profile', attrs: { jid: shop }, content: [{ tag: 'website', attrs: {}, content: Buffer.from('https://example.invalid') }] }
          ] }] };
        }
      });
      const adapter = adapterWith(daemon);

      await expect(adapter.getBusinessCatalog(shop)).resolves.toEqual({
        products: [{ id: 'p1', name: 'Cake', description: undefined, url: 'https://example.invalid/cake' }],
        cursor: 'cursor-2',
        websites: ['https://example.invalid']
      });
      await expect(adapter.getBusinessCatalog(shop, 'cursor-2')).resolves.not.toHaveProperty('websites');
      expect(daemon.sent.filter((node) => node.attrs.xmlns === 'w:biz')).toHaveLength(1);
      await expect(adapter.getBusinessCatalog('351911111111@c.us')).rejects.toThrow('authoritative JIDs');
    });

    it('passes WhatsApp rate limits through as provider rate limits', async () => {
      const daemon = fakeProtocolDaemon({
        answer: () => { throw new ProtocolIqError(429, 'rate-overlimit'); }
      });
      const adapter = adapterWith(daemon);

      const failure = await adapter.linkCommunityGroup(child, community).catch((error: unknown) => error);
      expect(findTransportRateLimitError(failure)).toMatchObject({ providerId: 'whatsmeow' });
    });

    describe('group history shares', () => {
      const group = '120363000000000011@g.us';
      const audience = {
        receivers: ['100000000000031@lid'], joinTime: 1_765_000_000, addressingMode: 'lid',
        maxMessages: 100, windowSeconds: 1_209_600, disappearing: false
      };

      function historyDaemon(overrides: Record<string, (body: unknown) => unknown> = {}) {
        const bodies: Record<string, unknown[]> = {};
        const record = (route: string, handler: (body: unknown) => unknown) => (body: unknown) => {
          (bodies[route] ??= []).push(body);
          return handler(body);
        };
        const routes: Record<string, (body: unknown) => unknown> = {
          'POST /v1/group-history/gate': () => ({ enabled: true }),
          'POST /v1/group-history/audience': () => ({ shareToken: 'share-1', audience, cachedEligible: 0 }),
          'POST /v1/group-history/prepare': () => ({
            archivedMediaToUpload: ['archived-photo'],
            messageSources: { cached: 0, linked: 0, archived: 2, archivedMediaUploaded: 0, phone: 0 }
          }),
          'POST /v1/media/upload': () => ({
            directPath: '/v/t62/x', mediaKey: 'a2V5', fileSha256: 'c2hh', fileEncSha256: 'ZW5j', fileLength: 4, mediaKeyTimestamp: 1_765_000_100
          }),
          'POST /v1/group-history/send': () => ({
            historyReceiverCount: 1, nonHistoryReceiverCount: 0, sharedMessageCount: 2,
            messageSources: { cached: 0, linked: 0, archived: 2, archivedMediaUploaded: 1, phone: 0 },
            archiveCoverage: { leftOut: 0, capacity: 25 }, bundleMessageId: '3EB0BUNDLE', noticeMessageId: '3EB0NOTICE'
          }),
          ...overrides
        };
        const daemon = fakeProtocolDaemon({
          answer: () => { throw new Error('no stanza expected'); },
          routes: Object.fromEntries(Object.entries(routes).map(([route, handler]) => [route, record(route, handler)]))
        });
        return { daemon, bodies };
      }

      function archive() {
        const reads: unknown[] = [];
        const photo = vi.fn(async () => Buffer.from('JPEG'));
        const rows = [
          { id: 'archived-text', fromMe: false, authorWid: '351900000031@c.us', timestamp: new Date(1_764_999_000_500), text: 'Hello' },
          {
            id: 'archived-photo', fromMe: true, timestamp: new Date(1_764_999_100_000), text: 'A caption',
            media: { kind: 'image' as const, mimeType: 'image/jpeg', sizeBytes: 4, read: photo }
          }
        ];
        return {
          reads, photo,
          read: async (chat: string, window: { since: Date; until: Date; limit: number }) => {
            reads.push({ chat, window });
            return rows;
          }
        };
      }

      it('shares the selected history with the archive and its retained files, as the Baileys sender did', async () => {
        const { daemon, bodies } = historyDaemon();
        const chatArchive = archive();
        const adapter = new WhatsmeowRpcAdapter(config(), {
          spawnDaemon: false, fetchImpl: daemon.fetchImpl, readArchivedGroupHistory: chatArchive.read
        });

        const result = await adapter.sendGroupHistoryBundle(group, ['100000000000031@lid', '100000000000031@lid'], { selectedMessageCount: 25 });

        expect(bodies['POST /v1/group-history/audience']).toEqual([{ chatId: group, requested: ['100000000000031@lid'] }]);
        expect(chatArchive.reads).toEqual([{ chat: group, window: {
          since: new Date((audience.joinTime - audience.windowSeconds) * 1000), until: new Date(audience.joinTime * 1000), limit: 25
        } }]);
        // The file stays with the runtime: the daemon gets the record, then the uploaded copy.
        expect(bodies['POST /v1/group-history/prepare']).toEqual([{
          shareToken: 'share-1', count: 25, archiveRead: true,
          archived: [
            { id: 'archived-text', fromMe: false, timestamp: 1_764_999_000, authorWid: '351900000031@c.us', text: 'Hello' },
            { id: 'archived-photo', fromMe: true, timestamp: 1_764_999_100, text: 'A caption', media: { kind: 'image', mimeType: 'image/jpeg' } }
          ]
        }]);
        const upload = bodies['POST /v1/media/upload']![0] as { raw: Uint8Array; query: Record<string, string> };
        expect(upload.query).toEqual({ kind: 'image' });
        expect(Buffer.from(upload.raw).toString()).toBe('JPEG');
        expect(bodies['POST /v1/group-history/send']).toEqual([{ shareToken: 'share-1', uploadedMedia: [{
          id: 'archived-photo', directPath: '/v/t62/x', mediaKey: 'a2V5', fileSha256: 'c2hh', fileEncSha256: 'ZW5j',
          fileLength: 4, mediaKeyTimestamp: 1_765_000_100
        }] }]);
        expect(result).toEqual({
          chatId: group, requestedParticipantWids: ['100000000000031@lid'], selectedMessageCount: 25,
          historyReceiverCount: 1, nonHistoryReceiverCount: 0, sharedMessageCount: 2,
          messageSources: { cached: 0, linked: 0, archived: 2, archivedMediaUploaded: 1, phone: 0 },
          archiveCoverage: { leftOut: 0, capacity: 25 }, providerId: 'whatsmeow',
          bundleMessageId: '3EB0BUNDLE', noticeMessageId: '3EB0NOTICE'
        });
      });

      it('skips like the Baileys sender: no audience, no archive in disappearing groups, oversized files left out', async () => {
        const skipped = historyDaemon({ 'POST /v1/group-history/audience': () => ({ skippedReason: 'no-history-receivers' }) });
        const skippedAdapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: skipped.daemon.fetchImpl });
        await expect(skippedAdapter.sendGroupHistoryBundle(group, ['100000000000031@lid'], { selectedMessageCount: 50 })).resolves.toEqual({
          chatId: group, requestedParticipantWids: ['100000000000031@lid'], selectedMessageCount: 50,
          historyReceiverCount: 0, nonHistoryReceiverCount: 0, skippedReason: 'no-history-receivers', providerId: 'whatsmeow'
        });
        expect(skipped.bodies['POST /v1/group-history/prepare']).toBeUndefined();
        await expect(skippedAdapter.sendGroupHistoryBundle(group, [], { selectedMessageCount: 50 }))
          .resolves.toMatchObject({ skippedReason: 'no-participants', providerId: 'whatsmeow' });

        const disappearing = historyDaemon({
          'POST /v1/group-history/audience': () => ({ shareToken: 'share-2', audience: { ...audience, disappearing: true }, cachedEligible: 0 }),
          'POST /v1/group-history/prepare': () => ({ skippedReason: 'no-history-messages', messageSources: { cached: 0, linked: 0, archived: 0, archivedMediaUploaded: 0, phone: 3 } })
        });
        const chatArchive = archive();
        const disappearingAdapter = new WhatsmeowRpcAdapter(config(), {
          spawnDaemon: false, fetchImpl: disappearing.daemon.fetchImpl, readArchivedGroupHistory: chatArchive.read
        });
        await expect(disappearingAdapter.sendGroupHistoryBundle(group, ['100000000000031@lid'], { selectedMessageCount: 25 }))
          .resolves.toMatchObject({ skippedReason: 'no-history-messages', messageSources: { phone: 3 } });
        expect(chatArchive.reads).toEqual([]);
        expect(disappearing.bodies['POST /v1/group-history/prepare']).toEqual([{ shareToken: 'share-2', count: 25, archiveRead: false, archived: [] }]);

        const oversized = historyDaemon();
        const big = archive();
        const adapter = new WhatsmeowRpcAdapter(config(), {
          spawnDaemon: false, fetchImpl: oversized.daemon.fetchImpl,
          readArchivedGroupHistory: async (chat, window) => (await big.read(chat, window)).map((row) =>
            row.media ? { ...row, media: { ...row.media, sizeBytes: 17 * 1024 * 1024 } } : row)
        });
        await adapter.sendGroupHistoryBundle(group, ['100000000000031@lid'], { selectedMessageCount: 25 });
        expect(big.photo).not.toHaveBeenCalled();
        expect(oversized.bodies['POST /v1/group-history/send']).toEqual([{ shareToken: 'share-1', uploadedMedia: [] }]);
      });

      it('adds members, invites a refused one with the comment, and shares history with the added member only', async () => {
        const { daemon, bodies } = historyDaemon({
          'POST /v1/groups/participants/add': (body) => {
            const { participantWid } = body as { participantWid: string };
            return participantWid === '351900000032@s.whatsapp.net'
              ? { participantWid, statusCode: 403, message: 'privacy', isInviteV4Sent: true }
              : { participantWid, statusCode: 200 };
          }
        });
        const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: daemon.fetchImpl });

        const result = await adapter.addParticipantsWithHistory(group, ['351900000031@s.whatsapp.net', '351900000032@s.whatsapp.net'], {
          selectedMessageCount: 25, comment: 'Welcome'
        });

        expect(bodies['POST /v1/groups/participants/add']).toEqual([
          expect.objectContaining({ chatId: group, participantWid: '351900000031@s.whatsapp.net', autoSendInviteV4: true, inviteComment: 'Welcome' }),
          expect.objectContaining({ chatId: group, participantWid: '351900000032@s.whatsapp.net', autoSendInviteV4: true, inviteComment: 'Welcome' })
        ]);
        const audienceBody = bodies['POST /v1/group-history/audience']![0] as { requested: string[]; addStartedAt: number };
        expect(audienceBody.requested).toEqual(['351900000031@s.whatsapp.net']);
        expect(audienceBody.addStartedAt).toEqual(expect.any(Number));
        expect(result.participants).toEqual([
          { participantWid: '351900000031@s.whatsapp.net', code: 200, isInviteV4Sent: false, historyRequested: true },
          { participantWid: '351900000032@s.whatsapp.net', code: 403, isInviteV4Sent: true, historyRequested: false }
        ]);
        expect(result.history).toMatchObject({ requestedParticipantWids: ['351900000031@s.whatsapp.net'], historyReceiverCount: 1 });
      });

      it('stops adding at a rate limit and shares no history', async () => {
        const { daemon, bodies } = historyDaemon({
          'POST /v1/groups/participants/add': () => new Response(JSON.stringify({ message: 'rate-overlimit', code: 'rate_overlimit' }), { status: 429 })
        });
        const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: daemon.fetchImpl });

        const result = await adapter.addParticipantsWithHistory(group, ['351900000031@s.whatsapp.net', '351900000032@s.whatsapp.net'], {
          selectedMessageCount: 25
        });

        expect(bodies['POST /v1/groups/participants/add']).toHaveLength(1);
        expect(bodies['POST /v1/group-history/audience']).toBeUndefined();
        expect(result.participants).toEqual([
          { participantWid: '351900000031@s.whatsapp.net', code: 429, message: 'rate-overlimit', isInviteV4Sent: false, historyRequested: false },
          { participantWid: '351900000032@s.whatsapp.net', isInviteV4Sent: false, historyRequested: false }
        ]);
        expect(consumeTransportRateLimitObservation(result)).toMatchObject({ providerId: 'whatsmeow' });
      });

      it('refuses to add with history when WhatsApp does not offer it for the group', async () => {
        const { daemon, bodies } = historyDaemon({ 'POST /v1/group-history/gate': () => ({ enabled: false }) });
        const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: daemon.fetchImpl });
        await expect(adapter.addParticipantsWithHistory(group, ['351900000031@s.whatsapp.net'], { selectedMessageCount: 25 }))
          .rejects.toThrow('WhatsApp group-history sender is not enabled for this group.');
        expect(bodies['POST /v1/groups/participants/add']).toBeUndefined();
        await expect(adapter.canSendGroupHistoryBundle('351900000031@s.whatsapp.net')).resolves.toBe(false);
      });
    });

    it('keeps the ledger in the daemon: a load reads it, a save fences before it writes', async () => {
      const reads: string[] = [];
      let daemonPayload: string | undefined;
      const store = daemonCommunityMutationLedgerStore({
        read: async () => { reads.push('daemon'); return daemonPayload; },
        write: async (payload) => { daemonPayload = payload; }
      });
      await expect(store.load()).resolves.toBeUndefined();
      const order: string[] = [];
      await store.save({ version: 3, mutations: [{ marker: true }] } as never, () => order.push('fence'));
      expect(order).toEqual(['fence']);
      await expect(store.load()).resolves.toEqual({ version: 3, mutations: [{ marker: true }] });
      expect(reads.length).toBe(2);
    });
  });

  it('sends contact cards as host-written vCards through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'contacts-1', remoteChatId: 'group@g.us', addressMode: 'direct' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.sendContacts('group@g.us', [{ name: 'Gym; desk', phones: ['+351 210 000 000', '351 912 345 678'], organization: 'Crag Club' }],
      { idempotencyKey: 'contacts:1' })).resolves.toMatchObject({ messageId: 'contacts-1' });
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/chats/operate', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ chatId: 'group@g.us', kind: 'contacts', vcards: [[
        'BEGIN:VCARD', 'VERSION:3.0', 'N:;Gym\\; desk;;;', 'FN:Gym\\; desk', 'ORG:Crag Club;',
        'TEL;type=CELL;type=VOICE;waid=351210000000:+351 210 000 000', 'TEL;type=CELL;type=VOICE;waid=351912345678:+351 912 345 678', 'END:VCARD'
      ].join('\n')], idempotencyKey: 'contacts:1' })
    }));
    await expect(adapter.sendContacts('group@g.us', [{ name: 'No number', phones: ['call me'] }])).rejects.toThrow('not an international number');
    await expect(adapter.sendContacts('group@g.us', [])).rejects.toThrow('1-20 contact cards');
  });

  it('sends documents with base64 file data and WhatsApp-safe MIME type through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'doc-1',
      remoteChatId: 'group@g.us',
      addressMode: 'direct'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendDocument('group@g.us', {
      filename: 'archive.html',
      mimeType: 'text/html; charset=utf-8',
      buffer: Buffer.from('<!doctype html>')
    }, { caption: 'latest' })).resolves.toMatchObject({ messageId: 'doc-1' });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/document', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: 'group@g.us',
        filename: 'archive.html',
        mimeType: 'text/html',
        dataBase64: Buffer.from('<!doctype html>').toString('base64'),
        caption: 'latest',
        forceDocument: true
      })
    }));
  });

  it.each(['media', 'document'])('includes caption mentions in the %s RPC context', async kind => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'sent' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const file = { filename: 'trail.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('image') };
    const options = { caption: 'Hello @123', mentionedWids: ['123@lid'], mentionAll: true };
    if (kind === 'media') await adapter.sendMedia('group@g.us', file, options);
    else await adapter.sendDocument('group@g.us', file, options);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:32145/v1/send/${kind}`);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject(options);
  });

  it('sends WebP stickers through the media RPC with the sticker flag', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'sticker-1',
      remoteChatId: 'group@g.us',
      addressMode: 'direct'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendMedia('group@g.us', {
      filename: 'sticker.webp',
      mimeType: 'image/webp',
      buffer: Buffer.from('RIFF')
    }, { sticker: true })).resolves.toMatchObject({ messageId: 'sticker-1' });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/media', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: 'group@g.us',
        filename: 'sticker.webp',
        mimeType: 'image/webp',
        dataBase64: Buffer.from('RIFF').toString('base64'),
        sticker: true
      })
    }));
  });

  it('resizes one WebP sticker to the WhatsApp canvas before upload', async () => {
    clearStickerConformanceCache();
    const sharp = (await import('sharp')).default;
    const small = await sharp({ create: { width: 240, height: 120, channels: 4, background: { r: 40, g: 120, b: 200, alpha: 1 } } }).webp({ quality: 60 }).toBuffer();
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'sticker-sized',
      remoteChatId: 'group@g.us',
      addressMode: 'direct'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.sendMedia('group@g.us', {
      filename: 'small.webp', mimeType: 'image/webp', buffer: small
    }, { sticker: true })).resolves.toMatchObject({ messageId: 'sticker-sized' });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    const converted = await sharp(Buffer.from(body.dataBase64, 'base64')).metadata();
    expect(body.sticker).toBe(true);
    expect([converted.format, converted.width, converted.height]).toEqual(['webp', 512, 512]);
    expect(body.dataBase64).not.toBe(small.toString('base64'));
  });

  it('sends sticker packs through the sticker-pack RPC, conforming stickers to WhatsApp pack rules', async () => {
    const sharp = (await import('sharp')).default;
    const compliant = await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 200, g: 40, b: 40, alpha: 1 } } }).webp({ quality: 60 }).toBuffer();
    const small = await sharp({ create: { width: 240, height: 120, channels: 4, background: { r: 40, g: 120, b: 200, alpha: 1 } } }).webp({ quality: 60 }).toBuffer();
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'pack-1', remoteChatId: 'group@g.us', addressMode: 'direct' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.sendStickerPack('group@g.us', {
      id: 'delivery-0', name: 'Sticker Thief', publisher: 'Topo & Maré',
      stickers: [
        { file: { filename: 'a.webp', mimeType: 'image/webp', buffer: compliant }, emojis: ['🙂'] },
        { file: { filename: 'b.webp', mimeType: 'image/webp', buffer: small } }
      ]
    }, { idempotencyKey: 'pack:0' })).resolves.toMatchObject({ messageId: 'pack-1' });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:32145/v1/send/sticker-pack');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ chatId: 'group@g.us', packId: 'delivery-0', name: 'Sticker Thief', publisher: 'Topo & Maré', idempotencyKey: 'pack:0' });
    expect(body.stickers[0]).toEqual({ dataBase64: compliant.toString('base64'), emojis: ['🙂'] });
    const converted = await sharp(Buffer.from(body.stickers[1].dataBase64, 'base64')).metadata();
    expect([converted.format, converted.width, converted.height]).toEqual(['webp', 512, 512]);
  });

  it('favourites stickers on the bot account through the favourites RPC', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ count: 1, favorite: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const file = { filename: 'a.webp', mimeType: 'image/webp', buffer: Buffer.from('RIFF') };
    await expect(adapter.setFavoriteStickers([file], true)).resolves.toEqual({ count: 1 });
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/stickers/favorites', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ stickers: [{ dataBase64: Buffer.from('RIFF').toString('base64') }], favorite: true })
    }));
    await expect(adapter.setFavoriteStickers([], true)).rejects.toThrow('1-30');
    await expect(adapter.setFavoriteStickers([{ ...file, mimeType: 'image/png' }], true)).rejects.toThrow('image/webp');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reads one app state collection status from the daemon', async () => {
    const status = { collection: 'regular_low', version: 58, hasHash: true, recoveryRequestedAt: '2026-11-03T17:00:00.000Z', recoveryRequestId: 'req-1' };
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(status));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    await expect(adapter.getAppStateStatus('regular_low')).resolves.toEqual(status);
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/app-state/status?collection=regular_low', expect.objectContaining({ method: 'GET' }));
  });

  it('rejects empty, oversized, unnamed or non-WebP sticker packs before any RPC call', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'must-not-send' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const sticker = { file: { filename: 'a.webp', mimeType: 'image/webp', buffer: Buffer.from('RIFF') } };
    await expect(adapter.sendStickerPack('g@g.us', { id: 'p', name: 'n', stickers: [] })).rejects.toThrow('1-60');
    await expect(adapter.sendStickerPack('g@g.us', { id: 'p', name: 'n', stickers: Array(61).fill(sticker) })).rejects.toThrow('1-60');
    await expect(adapter.sendStickerPack('g@g.us', { id: 'p', name: ' ', stickers: [sticker] })).rejects.toThrow('name');
    await expect(adapter.sendStickerPack('g@g.us', { id: 'p', name: 'n', stickers: [{ file: { ...sticker.file, mimeType: 'image/png' } }] }))
      .rejects.toThrow('image/webp');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects non-WebP or captioned stickers before any RPC call', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'must-not-send' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const webp = { filename: 'sticker.webp', mimeType: 'image/webp', buffer: Buffer.from('RIFF') };

    await expect(adapter.sendMedia('group@g.us', { ...webp, mimeType: 'image/png' }, { sticker: true }))
      .rejects.toThrow('Stickers must be image/webp');
    await expect(adapter.sendMedia('group@g.us', webp, { sticker: true, caption: 'hi' }))
      .rejects.toThrow('Stickers cannot carry a caption');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects oversized documents before RPC addressing or private fallback', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ messageId: 'must-not-send' }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendDocument('member@lid', {
      filename: 'oversized.html',
      mimeType: 'text/html',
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

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads chat messages through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messages: [
        {
          id: 'false_group@g.us_newer_member@lid',
          chatId: 'group@g.us',
          authorWid: 'member@lid',
          senderWid: 'member@lid',
          fromMe: false,
          timestamp: '2026-07-15T11:00:00.000Z',
          type: 'chat',
          body: 'newer',
          hasMedia: false,
          links: [],
          mentions: [],
          context: 'group'
        },
        {
          id: 'false_group@g.us_older_member@lid',
          chatId: 'group@g.us',
          authorWid: 'member@lid',
          senderWid: 'member@lid',
          fromMe: false,
          timestamp: '2026-07-15T10:00:00.000Z',
          type: 'chat',
          body: 'older',
          hasMedia: false,
          links: [],
          mentions: [],
          context: 'group'
        }
      ]
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getChatMessages('group@g.us', { limit: 2, fromMe: false })).resolves.toMatchObject([
      { id: 'false_group@g.us_older_member@lid', timestamp: new Date('2026-07-15T10:00:00.000Z') },
      { id: 'false_group@g.us_newer_member@lid', timestamp: new Date('2026-07-15T11:00:00.000Z') }
    ]);

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/chats/group%40g.us/messages?limit=2&fromMe=false', expect.objectContaining({
      method: 'GET'
    }));
  });

  it('strictly parses canonical archive metadata from daemon chat history', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messages: [rpcMessage({
        id: 'false_group@g.us_unknown_member@lid',
        type: 'unknown',
        body: '',
        archive: {
          version: 1,
          disposition: 'unsupported_diagnostic',
          reason: 'unsupported_provider_object',
          providerId: 'whatsmeow',
          observationKind: 'content',
          sourceEventId: 'false_group@g.us_unknown_member@lid',
          detectedObjectTypes: ['requestPhoneNumberMessage']
        }
      })]
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getChatMessages('group@g.us')).resolves.toMatchObject([{
      id: 'false_group@g.us_unknown_member@lid',
      transportProviderId: 'whatsmeow',
      archive: {
        version: 1,
        disposition: 'unsupported_diagnostic',
        reason: 'unsupported_provider_object',
        providerId: 'whatsmeow',
        observationKind: 'content',
        sourceEventId: 'false_group@g.us_unknown_member@lid',
        detectedObjectTypes: ['requestPhoneNumberMessage']
      }
    }]);
  });

  it.each([
    { version: 2, disposition: 'user_content' },
    { version: 1, disposition: 'visible' },
    { version: 1, disposition: 'user_content', providerId: '' },
    { version: 1, disposition: 'unsupported_diagnostic', rawProtobuf: { field: 'must-not-cross-rpc' } },
    { version: 1, disposition: 'unsupported_diagnostic', payload: { secret: 'must-not-cross-rpc' } }
  ])('rejects unsafe or non-canonical archive metadata from chat history: %j', async (archive) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messages: [{
        ...rpcMessage({ id: 'false_group@g.us_unsafe-archive_member@lid' }),
        archive
      }]
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getChatMessages('group@g.us')).rejects.toThrow();
  });

  it('reads and acknowledges bounded durable object state updates', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes('/v1/object-state/pending')) {
        return jsonResponse({
          pollVotes: [{
            sourceWaMsgId: 'vote-update-1',
            pollWaMsgId: 'poll-origin-1',
            pollChatId: 'group@g.us',
            voterWid: 'member@lid',
            selectedOptions: [{ id: 'alpha', name: 'Alpha', number: 1 }],
            selectedOptionIds: ['alpha'],
            selectedOptionNames: ['Alpha'],
            selectedOptionNumbers: [1],
            interactedAt: '2026-08-04T10:06:00.000Z',
            receivedAt: '2026-08-04T10:06:00.250Z'
          }],
          objectStateUpdates: [{
            sourceWaMsgId: 'response-update-1',
            targetWaMsgId: 'event-origin-1',
            chatId: 'group@g.us',
            actorWid: 'member@lid',
            occurredAt: '2026-08-04T10:05:00.000Z',
            removed: false,
            payload: { version: 1, kind: 'event_response', response: 'going', guestCount: 1 }
          }]
        });
      }
      expect(init?.body).toBe(JSON.stringify({
        sourceWaMsgIds: ['vote-update-1', 'response-update-1']
      }));
      return jsonResponse({ deleted: 2 });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getPendingObjectStateUpdates?.(250)).resolves.toEqual({
      pollVotes: [expect.objectContaining({
        sourceWaMsgId: 'vote-update-1',
        interactedAt: new Date('2026-08-04T10:06:00.000Z'),
        receivedAt: new Date('2026-08-04T10:06:00.250Z')
      })],
      objectStateUpdates: [expect.objectContaining({
        sourceWaMsgId: 'response-update-1',
        occurredAt: new Date('2026-08-04T10:05:00.000Z'),
        payload: { version: 1, kind: 'event_response', response: 'going', guestCount: 1 }
      })]
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:32145/v1/object-state/pending?limit=250',
      expect.objectContaining({ method: 'GET' })
    );

    await expect(adapter.acknowledgeObjectStateUpdates?.([
      'vote-update-1',
      ' response-update-1 ',
      'vote-update-1'
    ])).resolves.toEqual({ deleted: 2 });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:32145/v1/object-state/ack',
      expect.objectContaining({ method: 'POST' })
    );
    await expect(adapter.getPendingObjectStateUpdates?.(1_001)).rejects.toThrow(/between 1 and 1000/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects durable poll history rows without an update-message ID', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      pollVotes: [{
        pollWaMsgId: 'poll-origin-1',
        pollChatId: 'group@g.us',
        voterWid: 'member@lid',
        selectedOptions: [],
        selectedOptionIds: [],
        selectedOptionNames: [],
        selectedOptionNumbers: [],
        interactedAt: '2026-08-04T10:06:00.000Z'
      }],
      objectStateUpdates: []
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getPendingObjectStateUpdates?.(250)).rejects.toThrow(/missing sourceWaMsgId/);
  });

  it('rejects unsafe fields in pending object state payloads', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      pollVotes: [],
      objectStateUpdates: [{
        sourceWaMsgId: 'response-update-1',
        targetWaMsgId: 'event-origin-1',
        chatId: 'group@g.us',
        actorWid: 'member@lid',
        occurredAt: '2026-08-04T10:05:00.000Z',
        removed: false,
        payload: {
          version: 1,
          kind: 'event_response',
          response: 'going',
          messageSecret: 'must-not-cross-rpc'
        }
      }]
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getPendingObjectStateUpdates?.(10)).rejects.toThrow();
  });

  it('builds quoted message chains from daemon chat messages', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messages: [
        rpcMessage({
          id: 'false_group@g.us_parent_member@lid',
          body: 'parent',
          timestamp: '2026-07-15T09:00:00.000Z'
        }),
        rpcMessage({
          id: 'false_group@g.us_quoted_member@lid',
          body: 'quoted',
          replyTo: { messageId: 'false_group@g.us_parent_member@lid' },
          timestamp: '2026-07-15T10:00:00.000Z'
        })
      ]
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const message = normalizedMessage({
      id: 'false_group@g.us_reply_member@lid',
      body: 'reply',
      replyTo: { messageId: 'false_group@g.us_quoted_member@lid' },
      timestamp: new Date('2026-07-15T11:00:00.000Z')
    });

    await expect(adapter.getQuotedMessageChain(message)).resolves.toMatchObject([
      { id: 'false_group@g.us_parent_member@lid', body: 'parent' },
      { id: 'false_group@g.us_quoted_member@lid', body: 'quoted' }
    ]);

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/chats/group%40g.us/messages?limit=80', expect.objectContaining({
      method: 'GET'
    }));
  });

  it('downloads media through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      found: true,
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      dataBase64: Buffer.from('media-bytes').toString('base64')
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.downloadMedia('false_group@g.us_msg-1_member@lid')).resolves.toEqual({
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('media-bytes')
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/messages/false_group%40g.us_msg-1_member%40lid/media', expect.objectContaining({
      method: 'GET'
    }));
  });

  it('returns null when daemon media is unavailable', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ found: false }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.downloadMedia('false_group@g.us_missing_member@lid')).resolves.toBeNull();
  });

  it('streams daemon media to a bounded file without base64 JSON', async () => {
    const bytes = Buffer.from('streamed-media-bytes');
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(bytes, {
      status: 200,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(bytes.length),
        'x-wabp-filename-base64': Buffer.from('vídeo original.mp4').toString('base64')
      }
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const root = await mkdtemp(path.join(os.tmpdir(), 'whatsmeow-media-file-'));
    const destination = path.join(root, 'media.bin');
    try {
      await expect(adapter.downloadMediaToFile('message-1', destination, { maxBytes: 1000 })).resolves.toEqual({
        ok: true,
        filename: 'vídeo original.mp4',
        mimeType: 'video/mp4',
        sizeBytes: bytes.length
      });
      await expect(readFile(destination)).resolves.toEqual(bytes);
      expect(fetchImpl).toHaveBeenCalledWith(
        'http://127.0.0.1:32145/v1/messages/message-1/media-file',
        expect.objectContaining({ method: 'GET' })
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a declared oversized media file before writing it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('oversized', {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': '5000' }
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const root = await mkdtemp(path.join(os.tmpdir(), 'whatsmeow-media-limit-'));
    const destination = path.join(root, 'media.bin');
    try {
      await expect(adapter.downloadMediaToFile('message-2', destination, { maxBytes: 1000 })).resolves.toEqual({
        ok: false,
        reason: 'too-large',
        sizeBytes: 5000
      });
      await expect(stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('prepares chat history through the daemon sync endpoint', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      requested: true,
      started: true
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.prepareChatHistoryForArchive('group@g.us', { syncWaitMs: 0 })).resolves.toEqual({
      chatId: 'group@g.us',
      historySync: {
        requested: true,
        started: true
      }
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/chats/history-sync', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ chatId: 'group@g.us', count: 50 })
    }));
  });

  it('passes archived oldest message seed to the daemon sync endpoint', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      requested: true,
      started: true
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.prepareChatHistoryForArchive('10000000000025@lid', {
      syncWaitMs: 0,
      syncMessageCount: 25,
      oldestMessage: {
        chatId: '10000000000025@lid',
        messageId: 'false_10000000000025@lid_stanza-1',
        fromMe: false,
        timestamp: new Date('2026-06-10T09:00:00.000Z'),
        senderWid: '10000000000025@lid'
      }
    })).resolves.toEqual({
      chatId: '10000000000025@lid',
      historySync: {
        requested: true,
        started: true
      }
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/chats/history-sync', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: '10000000000025@lid',
        count: 25,
        oldestMessage: {
          chatId: '10000000000025@lid',
          messageId: 'false_10000000000025@lid_stanza-1',
          fromMe: false,
          timestamp: '2026-06-10T09:00:00.000Z',
          senderWid: '10000000000025@lid'
        }
      })
    }));
  });

  it.each(['content', 'update', 'system'] as const)('emits %s daemon message observations to handlers', async (kind) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const onMessage = vi.fn();

    (adapter as unknown as { handlers: { onMessage: typeof onMessage } }).handlers = { onMessage };
    await (adapter as unknown as {
      handleEvent(event: unknown): Promise<void>;
    }).handleEvent({
      type: 'message',
      at: '2026-07-15T12:00:00.000Z',
      sourceEventId: 'source-event-1',
      messageKind: kind,
      normalizedMessage: {
        id: 'false_group@g.us_msg-1_member@lid',
        chatId: 'group@g.us',
        authorWid: 'member@lid',
        senderWid: 'member@lid',
        fromMe: false,
        timestamp: '2026-07-15T12:00:00.000Z',
        type: 'chat',
        body: 'hello',
        hasMedia: false,
        links: [],
        mentions: [],
        context: 'group'
      }
    });

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sourceEventId: 'source-event-1',
      kind,
      message: expect.objectContaining({
        id: 'false_group@g.us_msg-1_member@lid',
        timestamp: new Date('2026-07-15T12:00:00.000Z')
      })
    }));
  });

  it('passes on how WhatsApp delivered a message only when the daemon reports both flags', async () => {
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>() });
    const onMessage = vi.fn();
    (adapter as unknown as { handlers: { onMessage: typeof onMessage } }).handlers = { onMessage };
    const deliver = (privacy: unknown) => (adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent({
      type: 'message', at: '2026-07-15T12:00:00.000Z', sourceEventId: 'source-event-1', messageKind: 'content',
      normalizedMessage: {
        id: 'false_group@g.us_msg-1_member@lid', chatId: 'group@g.us', authorWid: 'member@lid', senderWid: 'member@lid',
        fromMe: false, timestamp: '2026-07-15T12:00:00.000Z', type: 'image', body: '', hasMedia: true, links: [], mentions: [],
        context: 'group', ...(privacy === undefined ? {} : { privacy })
      }
    });
    const delivered = () => (onMessage.mock.calls.at(-1)![0] as { message: Record<string, unknown> }).message;
    await deliver({ viewOnce: true, disappearing: false, extra: 'ignored' });
    expect(delivered().privacy).toEqual({ viewOnce: true, disappearing: false });
    await deliver({ viewOnce: true });
    expect(delivered()).not.toHaveProperty('privacy');
    await deliver(undefined);
    expect(delivered()).not.toHaveProperty('privacy');
  });

  it('overlays authoritative live-event provenance onto validated archive metadata', async () => {
    const adapter = new WhatsmeowRpcAdapter(config(), {
      spawnDaemon: false,
      fetchImpl: vi.fn<typeof fetch>()
    });
    const onMessage = vi.fn();
    (adapter as unknown as { handlers: { onMessage: typeof onMessage } }).handlers = { onMessage };

    await (adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent({
      type: 'message',
      at: '2026-07-15T12:00:00.000Z',
      sourceEventId: 'authoritative-source-event',
      messageKind: 'system',
      normalizedMessage: rpcMessage({
        id: 'false_group@g.us_pin_member@lid',
        type: 'pin_in_chat',
        body: 'Pinned a message',
        archive: {
          version: 1,
          disposition: 'semantic_system',
          reason: 'pin_event',
          providerId: 'untrusted-provider-claim',
          observationKind: 'content',
          sourceEventId: 'stale-inner-source-event',
          mutation: {
            kind: 'edit',
            occurredAt: '2026-07-15T11:59:58.123Z'
          },
          detectedObjectTypes: ['pinInChatMessage']
        }
      })
    });

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sourceEventId: 'authoritative-source-event',
      kind: 'system',
      message: expect.objectContaining({
        transportProviderId: 'whatsmeow',
        archive: {
          version: 1,
          disposition: 'semantic_system',
          reason: 'pin_event',
          providerId: 'whatsmeow',
          observationKind: 'system',
          sourceEventId: 'authoritative-source-event',
          mutation: {
            kind: 'edit',
            occurredAt: '2026-07-15T11:59:58.123Z'
          },
          detectedObjectTypes: ['pinInChatMessage']
        }
      })
    }));
  });

  it('validates and preserves canonical payloads from the Go RPC boundary', async () => {
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>() });
    const onMessage = vi.fn();
    (adapter as unknown as { handlers: { onMessage: typeof onMessage } }).handlers = { onMessage };

    await (adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent({
      type: 'message',
      at: '2026-07-15T12:00:00.000Z',
      sourceEventId: 'source-event-poll',
      messageKind: 'content',
      normalizedMessage: rpcMessage({
        id: 'false_group@g.us_poll-1_member@lid',
        type: 'poll_creation',
        body: 'Dinner?',
        payload: {
          version: 1,
          kind: 'poll',
          poll: {
            question: 'Dinner?',
            options: [{ id: 'abc123', name: '1) Yes', ordinal: 1 }],
            selectableOptionsCount: 1,
            allowAddOption: false,
            hideParticipantName: false
          }
        }
      })
    });

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.objectContaining({
        payload: expect.objectContaining({ version: 1, kind: 'poll' })
      })
    }));
  });

  it('rejects unsafe or non-canonical payloads at the Go RPC boundary', async () => {
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>() });
    const onMessage = vi.fn();
    (adapter as unknown as { handlers: { onMessage: typeof onMessage } }).handlers = { onMessage };

    await expect((adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent({
      type: 'message',
      at: '2026-07-15T12:00:00.000Z',
      sourceEventId: 'source-event-unsafe',
      messageKind: 'content',
      normalizedMessage: {
        ...rpcMessage({ id: 'false_group@g.us_poll-unsafe_member@lid' }),
        payload: {
          version: 1,
          kind: 'poll',
          poll: {
            question: 'Unsafe?',
            options: [],
            selectableOptionsCount: 1,
            allowAddOption: false,
            hideParticipantName: false,
            encKey: 'must-not-cross-rpc'
          }
        }
      }
    })).rejects.toThrow();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it.each([
    [{ messageKind: 'content' }, 'sourceEventId'],
    [{ sourceEventId: 'source-event-1' }, 'messageKind'],
    [{ sourceEventId: 'source-event-1', messageKind: 'legacy' }, 'messageKind']
  ])('rejects daemon message events without a valid required envelope field: %s', async (fields, expectedField) => {
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>() });

    await expect((adapter as unknown as {
      handleEvent(event: unknown): Promise<void>;
    }).handleEvent({
      type: 'message',
      at: '2026-07-15T12:00:00.000Z',
      ...fields,
      normalizedMessage: rpcMessage({ id: 'false_group@g.us_msg-1_member@lid' })
    })).rejects.toThrow(expectedField);
  });

  it('passes person and group picture changes to the archive queue without downloading', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const onPictureChanged = vi.fn(async () => {});
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl, onPictureChanged });
    const handle = (adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent.bind(adapter);
    await handle({ type: 'picture', chatId: '123@lid', at: '2026-12-18T23:53:00Z' });
    await handle({ type: 'picture', chatId: '123@g.us', pictureRemoved: true, at: '2026-12-18T23:53:00Z' });
    await handle({ type: 'picture', chatId: 'status@broadcast' });
    expect(onPictureChanged.mock.calls).toEqual([
      ['123@lid', undefined], ['123@g.us', new Date('2026-12-18T23:53:00Z')]
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('passes accepted group send totals through to the account observer', async () => {
    const onGroupMessageSent = vi.fn(async () => {});
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>(),
      chatStateObserver: { onGroupMessageSent, onReceipts: vi.fn(), onState: vi.fn() } });
    const handle = (adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent.bind(adapter);
    const sent = { chatId: '123@g.us', messageId: 'stanza', recipientCount: 0 };
    await handle({ type: 'group_message_sent', groupMessageSent: sent });
    expect(onGroupMessageSent).toHaveBeenCalledExactlyOnceWith(sent);
  });

  it('persists organization events and verified Settings readbacks through the account observer', async () => {
    const onOrganization = vi.fn(async () => {});
    const action = { kind: 'favorites', at: 123, chats: ['123@g.us'] };
    const organization = { collection: 'favorites', version: '2', startedAt: 125, actions: [action] };
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ complete: true, favorite: true, organization }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl,
      chatStateObserver: { onOrganization, onGroupMessageSent: vi.fn(), onReceipts: vi.fn(), onState: vi.fn() } });
    const handle = (adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent.bind(adapter);
    await handle({ type: 'chat_organization', chatOrganization: [action] });
    expect(onOrganization).toHaveBeenNthCalledWith(1, [action]);
    await expect(adapter.operateNativeChatSettings('123@g.us', { kind: 'set-chat-favorite', enabled: true }))
      .resolves.toEqual({ complete: true, favorite: true });
    expect(onOrganization).toHaveBeenNthCalledWith(2, organization);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('reconciles local chat settings on each SSE connection', async () => {
    let connections = 0;
    let closeFirst: (() => void) | undefined;
    const at = '2026-12-18T12:00:00.000Z';
    const onState = vi.fn(async () => {});
    const onReceipts = vi.fn(async () => {});
    const onGroupMessageSent = vi.fn(async () => {});
    const health = { providerId: 'whatsmeow', ready: true, connected: true, userJid: 'bot@s.whatsapp.net' };
    const fetchImpl = vi.fn<typeof fetch>(async url => {
      const path = String(url);
      if (path.endsWith('/v1/chats/state')) {
        return jsonResponse([{ chatId: 'group@g.us', at, snapshot: true, fromFullSync: false, pinned: connections === 1 }]);
      }
      if (!path.endsWith('/v1/events')) return jsonResponse(health);
      connections++;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': connected\n\n: heartbeat\n\n'));
          if (connections === 1) closeFirst = () => controller.close();
        }
      }));
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl, chatStateObserver: { onState, onReceipts, onGroupMessageSent } });
    try {
      await adapter.start({});
      await vi.waitFor(() => expect(onState).toHaveBeenCalledWith([expect.objectContaining({ pinned: true })]));
      closeFirst?.();
      await vi.waitFor(() => expect(onState).toHaveBeenCalledWith([expect.objectContaining({ pinned: false })]), { timeout: 2_500 });
      expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/v1/chats/state'))).toHaveLength(3);
      expect(onReceipts).not.toHaveBeenCalled();
    } finally {
      await adapter.stop();
    }
  });

  it('reconnects daemon event streams after an unexpected close', async () => {
    let eventRequests = 0;
    let resolveSecondMessage: () => void = () => undefined;
    const secondMessage = new Promise<void>((resolve) => {
      resolveSecondMessage = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const path = String(url);
      if (path.endsWith('/v1/events')) {
        eventRequests += 1;
        const messageId = eventRequests === 1
          ? 'false_group@g.us_msg-1_member@lid'
          : 'false_group@g.us_msg-2_member@lid';
        return sseResponse([{
          type: 'message',
          at: '2026-07-15T12:00:00.000Z',
          sourceEventId: messageId,
          messageKind: 'content',
          normalizedMessage: rpcMessage({ id: messageId })
        }]);
      }
      if (path.endsWith('/v1/start') || path.endsWith('/v1/stop')) {
        return jsonResponse({
          providerId: 'whatsmeow',
          ready: true,
          connected: true,
          userJid: 'bot@s.whatsapp.net'
        });
      }
      return jsonResponse({ providerId: 'whatsmeow', ready: true, connected: true });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const onMessage = vi.fn((observation: TransportMessageObservation) => {
      if (observation.message.id === 'false_group@g.us_msg-2_member@lid') {
        resolveSecondMessage();
      }
    });

    await adapter.start({ onMessage });
    await withTimeout(secondMessage, 2_000, 'Timed out waiting for reconnected whatsmeow event stream.');
    await adapter.stop();

    expect(eventRequests).toBeGreaterThanOrEqual(2);
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sourceEventId: 'false_group@g.us_msg-1_member@lid',
      kind: 'content',
      message: expect.objectContaining({ id: 'false_group@g.us_msg-1_member@lid' })
    }));
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sourceEventId: 'false_group@g.us_msg-2_member@lid',
      kind: 'content',
      message: expect.objectContaining({ id: 'false_group@g.us_msg-2_member@lid' })
    }));
  });

  it('emits daemon poll vote events to handlers', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const onPollVote = vi.fn();

    (adapter as unknown as { handlers: { onPollVote: typeof onPollVote } }).handlers = { onPollVote };
    await (adapter as unknown as {
      handleEvent(event: unknown): Promise<void>;
    }).handleEvent({
      type: 'poll_vote',
      at: '2026-07-15T12:00:00.000Z',
      pollVote: {
        sourceWaMsgId: 'false_group@g.us_vote-1_member@lid',
        pollWaMsgId: 'true_group@g.us_poll_bot@lid',
        pollChatId: 'group@g.us',
        voterWid: 'member@lid',
        fromMe: false,
        selectedOptions: [{ id: 'abc123', name: '1) Alpha', number: 1 }],
        selectedOptionIds: ['abc123'],
        selectedOptionNames: ['1) Alpha'],
        selectedOptionNumbers: [1],
        interactedAt: '2026-07-15T12:00:00.000Z',
        receivedAt: '2026-07-15T12:00:00.250Z'
      }
    });

    expect(onPollVote).toHaveBeenCalledWith(expect.objectContaining({
      sourceWaMsgId: 'false_group@g.us_vote-1_member@lid',
      pollWaMsgId: 'true_group@g.us_poll_bot@lid',
      voterWid: 'member@lid',
      interactedAt: new Date('2026-07-15T12:00:00.000Z'),
      receivedAt: new Date('2026-07-15T12:00:00.250Z'),
      selectedOptionIds: ['abc123'],
      selectedOptionNumbers: [1]
    }));
  });

  it('rejects daemon poll vote events without a real update-message ID', async () => {
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>() });
    const onPollVote = vi.fn();
    (adapter as unknown as { handlers: { onPollVote: typeof onPollVote } }).handlers = { onPollVote };

    await expect((adapter as unknown as {
      handleEvent(event: unknown): Promise<void>;
    }).handleEvent({
      type: 'poll_vote',
      at: '2026-07-15T12:00:00.000Z',
      pollVote: {
        pollWaMsgId: 'true_group@g.us_poll_bot@lid',
        pollChatId: 'group@g.us',
        voterWid: 'member@lid',
        selectedOptions: [],
        selectedOptionIds: [],
        selectedOptionNames: [],
        selectedOptionNumbers: []
      }
    })).rejects.toThrow(/missing sourceWaMsgId/);
    expect(onPollVote).not.toHaveBeenCalled();
  });

  it.each([
    {
      sourceWaMsgId: 'false_group@g.us_event-response-1_member@lid',
      targetWaMsgId: 'true_group@g.us_event-1_bot@lid',
      chatId: 'group@g.us',
      actorWid: 'member@lid',
      occurredAt: '2026-08-04T10:05:00.000Z',
      removed: false,
      payload: { version: 1, kind: 'event_response', response: 'going', guestCount: 1 }
    },
    {
      sourceWaMsgId: 'false_group@g.us_location-2_member@lid',
      targetWaMsgId: 'false_group@g.us_location-1_member@lid',
      chatId: 'group@g.us',
      actorWid: 'member@lid',
      occurredAt: '2026-08-04T11:00:00.000Z',
      removed: false,
      payload: {
        version: 1,
        kind: 'live_location',
        location: { latitude: 38.7223, longitude: -9.1393, sequenceNumber: 4 }
      }
    }
  ])('validates and emits daemon $payload.kind state updates', async (objectStateUpdate) => {
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>() });
    const onObjectStateUpdate = vi.fn();
    (adapter as unknown as {
      handlers: { onObjectStateUpdate: typeof onObjectStateUpdate };
    }).handlers = { onObjectStateUpdate };

    await (adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent({
      type: 'object_state_update',
      at: objectStateUpdate.occurredAt,
      objectStateUpdate
    });

    expect(onObjectStateUpdate).toHaveBeenCalledWith(expect.objectContaining({
      sourceWaMsgId: objectStateUpdate.sourceWaMsgId,
      targetWaMsgId: objectStateUpdate.targetWaMsgId,
      occurredAt: new Date(objectStateUpdate.occurredAt),
      payload: objectStateUpdate.payload
    }));
  });

  it('rejects encrypted fields in object state RPC events', async () => {
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl: vi.fn<typeof fetch>() });
    const onObjectStateUpdate = vi.fn();
    (adapter as unknown as {
      handlers: { onObjectStateUpdate: typeof onObjectStateUpdate };
    }).handlers = { onObjectStateUpdate };

    await expect((adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent({
      type: 'object_state_update',
      at: '2026-08-04T10:05:00.000Z',
      objectStateUpdate: {
        sourceWaMsgId: 'response-1',
        targetWaMsgId: 'event-1',
        chatId: 'group@g.us',
        actorWid: 'member@lid',
        occurredAt: '2026-08-04T10:05:00.000Z',
        removed: false,
        payload: {
          version: 1,
          kind: 'event_response',
          response: 'going',
          encIV: 'must-not-cross-rpc'
        }
      }
    })).rejects.toThrow();
    expect(onObjectStateUpdate).not.toHaveBeenCalled();
  });

  it('reads durable poll vote snapshots from the daemon', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      pollWaMsgId: 'true_group@g.us_poll_bot@lid',
      coverage: 'complete',
      source: 'whatsmeow',
      votes: [{
        sourceWaMsgId: 'false_group@g.us_vote-1_member@lid',
        pollWaMsgId: 'true_group@g.us_poll_bot@lid',
        pollChatId: 'group@g.us',
        voterWid: 'member@lid',
        selectedOptions: [{ id: 'abc123', name: '1) Alpha', number: 1 }],
        selectedOptionIds: ['abc123'],
        selectedOptionNames: ['1) Alpha'],
        selectedOptionNumbers: [1],
        interactedAt: '2026-07-15T12:00:00.000Z',
        receivedAt: '2026-07-15T12:00:00.250Z'
      }]
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getPollVotes('true_group@g.us_poll_bot@lid')).resolves.toEqual({
      pollWaMsgId: 'true_group@g.us_poll_bot@lid',
      coverage: 'complete',
      source: 'whatsmeow',
      votes: [
        expect.objectContaining({
          sourceWaMsgId: 'false_group@g.us_vote-1_member@lid',
          pollWaMsgId: 'true_group@g.us_poll_bot@lid',
          voterWid: 'member@lid',
          selectedOptionNames: ['1) Alpha'],
          interactedAt: new Date('2026-07-15T12:00:00.000Z'),
          receivedAt: new Date('2026-07-15T12:00:00.250Z')
        })
      ]
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/polls/true_group%40g.us_poll_bot%40lid/votes',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('requests an authoritative poll snapshot at the supplied cutoff', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      pollWaMsgId: 'true_group@g.us_poll_bot@lid',
      coverage: 'complete',
      source: 'whatsmeow',
      completeThrough: '2026-08-01T12:35:00.000Z',
      votes: []
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const asOf = new Date('2026-08-01T12:34:56.789Z');

    await expect(adapter.getPollVotes('true_group@g.us_poll_bot@lid', { asOf })).resolves.toMatchObject({
      coverage: 'complete',
      source: 'whatsmeow',
      completeThrough: new Date('2026-08-01T12:35:00.000Z')
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/polls/true_group%40g.us_poll_bot%40lid/votes?asOf=2026-08-01T12%3A34%3A56.789Z',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('accepts a current poll snapshot without an update-message ID', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      pollWaMsgId: 'true_group@g.us_poll_bot@lid',
      coverage: 'complete',
      source: 'whatsmeow',
      votes: [{
        pollWaMsgId: 'true_group@g.us_poll_bot@lid',
        pollChatId: 'group@g.us',
        voterWid: 'member@lid',
        selectedOptions: [],
        selectedOptionIds: [],
        selectedOptionNames: [],
        selectedOptionNumbers: []
      }]
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    const readback = await adapter.getPollVotes('true_group@g.us_poll_bot@lid');
    expect(readback.votes).toEqual([
      expect.objectContaining({ pollWaMsgId: 'true_group@g.us_poll_bot@lid', voterWid: 'member@lid' })
    ]);
    expect(readback.votes[0]?.sourceWaMsgId).toBeUndefined();
  });

  it('deletes and prunes generic archive shadows through bounded daemon requests', async () => {
    const mutationResult = { deleted: 3, pollCreations: 1, objectStateEvents: 2 };
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(mutationResult));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.deleteArchiveShadows?.({
      messageIds: [
        'true_group@g.us_poll-1_bot@lid',
        'true_group@g.us_poll-1_bot@lid',
        'true_group@g.us_poll-2_bot@lid'
      ],
      chatIds: ['group@g.us', 'group@g.us']
    })).resolves.toEqual(mutationResult);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:32145/v1/archive-shadows/delete',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          messageIds: [
            'true_group@g.us_poll-1_bot@lid',
            'true_group@g.us_poll-2_bot@lid'
          ],
          chatIds: ['group@g.us']
        })
      })
    );

    const before = new Date('2026-07-01T00:00:00.000Z');
    await expect(adapter.pruneArchiveShadows?.(before, 250)).resolves.toEqual(mutationResult);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:32145/v1/archive-shadows/prune',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ before: before.toISOString(), limit: 250 })
      })
    );

    await expect(adapter.pruneArchiveShadows?.(before, 1001)).rejects.toThrow(/between 1 and 1000/);
    await expect(adapter.deleteArchiveShadows?.({
      messageIds: Array.from({ length: 1000 }, (_, index) => `message-${index}`),
      chatIds: ['one-too-many@g.us']
    })).rejects.toThrow(/limited to 1000/);
    await expect(adapter.deleteArchiveShadows?.({})).resolves.toEqual({
      deleted: 0,
      pollCreations: 0,
      objectStateEvents: 0
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('normalizes ready event bot JIDs before notifying handlers', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const onReady = vi.fn();

    (adapter as unknown as { handlers: { onReady: typeof onReady } }).handlers = { onReady };
    await (adapter as unknown as {
      handleEvent(event: unknown): Promise<void>;
    }).handleEvent({
      type: 'ready',
      at: '2026-07-15T12:00:00.000Z',
      botWid: '351999000101:25@s.whatsapp.net'
    });

    expect(onReady).toHaveBeenCalledWith('351999000101@s.whatsapp.net');
  });

  it('emits daemon participant lifecycle events to handlers', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const onParticipantChange = vi.fn();

    (adapter as unknown as { handlers: { onParticipantChange: typeof onParticipantChange } }).handlers = { onParticipantChange };
    await (adapter as unknown as {
      handleEvent(event: unknown): Promise<void>;
    }).handleEvent({
      type: 'participant_change',
      at: '2026-07-15T12:00:00.000Z',
      participantChange: {
        id: 'group@g.us:join:member@lid:1784116800',
        chatId: 'group@g.us',
        actorWid: 'admin@lid',
        affectedWids: ['member@lid'],
        action: 'join',
        timestamp: '2026-07-15T12:00:00.000Z'
      }
    });

    expect(onParticipantChange).toHaveBeenCalledWith(expect.objectContaining({
      id: 'group@g.us:join:member@lid:1784116800',
      chatId: 'group@g.us',
      actorWid: 'admin@lid',
      affectedWids: ['member@lid'],
      action: 'join',
      timestamp: new Date('2026-07-15T12:00:00.000Z')
    }));
  });

  it('advertises contextual sends for hybrid routing', () => {
    const provider = createWhatsmeowTransportProvider(new MockTransportAdapter());

    expect(provider.capabilities.has('getGroupParticipants')).toBe(true);
    expect(provider.capabilities.has('getChatMessages')).toBe(true);
    expect(provider.capabilities.has('sendText')).toBe(true);
    expect(provider.capabilities.has('sendPoll')).toBe(true);
    expect(provider.capabilities.has('getPollSendReceipt')).toBe(true);
    expect(provider.capabilities.has('releasePollSendReceipt')).toBe(true);
    expect(provider.capabilities.has('releasePollSendReceiptsByOwner')).toBe(true);
    expect(provider.capabilities.has('reactivatePollSendHistoryOwner')).toBe(true);
    expect(provider.capabilities.has('getGroupParticipantSnapshot')).toBe(true);
    expect(provider.capabilities.has('sendMedia')).toBe(true);
    expect(provider.capabilities.has('sendDocument')).toBe(true);
    expect(provider.capabilities.has('downloadMedia')).toBe(true);
    expect(provider.capabilities.has('saveContactToAddressBook')).toBe(true);
    expect(provider.capabilities.has('setAccountDisplayName')).toBe(true);
    expect(provider.capabilities.has('getQuotedMessageChain')).toBe(true);
    expect(provider.capabilities.has('deleteMessage')).toBe(true);
    expect(provider.capabilities.has('markMessageRead')).toBe(true);
    expect(provider.capabilities.has('pinMessage')).toBe(true);
    expect(provider.capabilities.has('unpinMessage')).toBe(true);
    expect(provider.capabilities.has('getCurrentBotWid')).toBe(true);
    expect(provider.capabilities.has('deleteArchiveShadows')).toBe(true);
    expect(provider.capabilities.has('pruneArchiveShadows')).toBe(true);
    expect(provider.capabilities.has('getPendingObjectStateUpdates')).toBe(true);
    expect(provider.capabilities.has('acknowledgeObjectStateUpdates')).toBe(true);
  });

  it('defers durable polling until the phone is linked', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith('/v1/events')) return openSseResponse();
      if (String(input).endsWith('/v1/messages/pending')) return jsonResponse({ messages: [] });
      return jsonResponse({ providerId: 'whatsmeow', ready: false, connected: true });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const internals = adapter as unknown as { wakePendingDrain(): void; handleEvent(event: unknown): Promise<void> };
    try {
      await adapter.start({});
      internals.wakePendingDrain();
      await Promise.resolve();
      expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith('/v1/messages/pending'))).toBe(false);
      await internals.handleEvent({ type: 'ready', botWid: '351900000001@s.whatsapp.net' });
      internals.wakePendingDrain();
      await vi.waitFor(() => expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith('/v1/messages/pending'))).toBe(true));
    } finally { await adapter.stop(); }
  });

  it('drains durable messages in order only after ingress opens and acknowledges suppression', async () => {
    let ingressOpen = false;
    const states = new Map([['first', 'pending'], ['second', 'pending']]);
    const delivered: string[] = [];
    const events = ['first', 'second'].map((deliveryId) => ({
      type: 'message', at: '2026-07-15T12:00:00.000Z', deliveryId,
      sourceEventId: `false_group@g.us_${deliveryId}_member@lid`,
      messageKind: 'content', normalizedMessage: rpcMessage({ id: `false_group@g.us_${deliveryId}_member@lid` })
    }));
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/v1/events')) return openSseResponse();
      if (path.endsWith('/v1/messages/pending')) return jsonResponse({
        messages: events.filter((event) => states.get(event.deliveryId) === 'pending').map((event) => ({ event, receivedAt: event.at })),
        reviewCount: 0
      });
      if (path.endsWith('/v1/messages/start')) {
        const { deliveryId } = JSON.parse(String(init?.body)) as { deliveryId: string };
        const updated = states.get(deliveryId) === 'pending';
        if (updated) states.set(deliveryId, 'started');
        return jsonResponse({ updated });
      }
      if (path.endsWith('/v1/messages/ack')) {
        const { deliveryId, status } = JSON.parse(String(init?.body)) as { deliveryId: string; status: string };
        states.set(deliveryId, status);
        return jsonResponse({ updated: true });
      }
      return jsonResponse({ providerId: 'whatsmeow', ready: true, connected: true, userJid: 'bot@s.whatsapp.net' });
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl, isIngressOpen: () => ingressOpen });
    await adapter.start({ onMessage: async (observation) => {
      delivered.push(observation.message.id);
      if (observation.message.id.includes('second')) observation.processingReceiptStatus = 'suppressed';
    } });
    expect(delivered).toEqual([]);
    ingressOpen = true;
    (adapter as unknown as { wakePendingDrain(): void }).wakePendingDrain();
    await vi.waitFor(() => expect(states.get('second')).toBe('suppressed'));
    expect(delivered).toEqual(events.map((event) => event.normalizedMessage.id));
    (adapter as unknown as { wakePendingDrain(): void }).wakePendingDrain();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(delivered).toHaveLength(2);
    await adapter.stop();
  });

  it('delivers a live ingestion fallback with its mention once even if the durable row also appears', async () => {
    const delivered: TransportMessageObservation[] = [];
    const receipts: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/v1/messages/start')) return jsonResponse({ updated: true });
      if (path.endsWith('/v1/messages/ack') || path.endsWith('/v1/messages/fallback-complete')) {
        receipts.push(path.split('/').pop() ?? '');
        return jsonResponse({ updated: true });
      }
      return jsonResponse({});
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    (adapter as unknown as { handlers: { onMessage: (observation: TransportMessageObservation) => Promise<void> } }).handlers = {
      onMessage: async (observation) => { delivered.push(observation); }
    };
    const event = {
      type: 'message', at: '2026-09-24T19:25:00.000Z', sourceEventId: 'source-1',
      fallbackDeliveryId: 'source-1:revision', messageKind: 'content',
      normalizedMessage: rpcMessage({
        body: '@bot make a location poll',
        mentions: [{ wid: 'bot@lid', token: '@bot', start: 0, length: 4 }]
      })
    };
    const internals = adapter as unknown as {
      handleVolatileMessage(event: unknown): Promise<void>;
      processDurableMessage(event: unknown, deliveryId: string): Promise<boolean>;
    };
    await internals.handleVolatileMessage(event);
    await internals.handleVolatileMessage(event);
    await internals.processDurableMessage({ ...event, deliveryId: event.fallbackDeliveryId }, event.fallbackDeliveryId);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.message.mentions).toEqual([{ wid: 'bot@lid', token: '@bot', start: 0, length: 4 }]);
    expect(receipts).toEqual(['fallback-complete', 'ack']);
  });

  it('halts later durable messages and requests a restart when a handler exceeds its deadline', async () => {
    vi.useFakeTimers();
    try {
      const deliveries: string[] = [];
      const reviewed: string[] = [];
      const restartRuntime = vi.fn();
      const events = ['hung', 'later'].map((deliveryId) => ({
        type: 'message', at: '2026-07-15T12:00:00.000Z', deliveryId,
        sourceEventId: `false_group@g.us_${deliveryId}_member@lid`,
        messageKind: 'content', normalizedMessage: rpcMessage({ id: `false_group@g.us_${deliveryId}_member@lid` })
      }));
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const path = String(input);
        if (path.endsWith('/v1/messages/pending')) return jsonResponse({ messages: events.map((event) => ({ event, receivedAt: event.at })), reviewCount: 0 });
        if (path.endsWith('/v1/messages/start')) return jsonResponse({ updated: true });
        if (path.endsWith('/v1/messages/review')) {
          reviewed.push((JSON.parse(String(init?.body)) as { deliveryId: string }).deliveryId);
          return jsonResponse({ updated: true });
        }
        if (path.endsWith('/v1/watchdog/restart')) return jsonResponse({ allowed: true, restartCount: 1 });
        return jsonResponse({ updated: true });
      });
      const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl, restartRuntime });
      (adapter as unknown as { handlers: { onMessage: (observation: TransportMessageObservation) => Promise<void> } }).handlers = {
        onMessage: async (observation) => {
          deliveries.push(observation.message.id);
          await new Promise<void>(() => undefined);
        }
      };
      const draining = (adapter as unknown as { drainPendingMessages(): Promise<void> }).drainPendingMessages();
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      expect(deliveries).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(180_000);
      await draining;
      expect(reviewed).toEqual(['hung']);
      expect(restartRuntime).toHaveBeenCalledTimes(1);
      expect(deliveries).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('detects a blocked SSE read after 75 seconds and records the incident', async () => {
    vi.useFakeTimers();
    try {
      const incidents: unknown[] = [];
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        if (String(input).endsWith('/v1/events')) return openSseResponse();
        if (String(input).endsWith('/v1/watchdog/incidents')) {
          incidents.push(JSON.parse(String(init?.body)));
          return jsonResponse({ recorded: true });
        }
        return jsonResponse({});
      });
      const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
      const controller = new AbortController();
      const reading = (adapter as unknown as { consumeEventStream(controller: AbortController, onConnected: () => void): Promise<void> })
        .consumeEventStream(controller, () => undefined);
      const rejected = expect(reading).rejects.toThrow(/no complete frame/);
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(75_000);
      await rejected;
      expect(incidents).toEqual([expect.objectContaining({ kind: 'stream_stalled', outcome: 'reconnecting' })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues reading heartbeats while a separate message handler is blocked', async () => {
    vi.useFakeTimers();
    try {
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      const encoder = new TextEncoder();
      const incidents: unknown[] = [];
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        if (String(input).endsWith('/v1/events')) return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(encoder.encode(': connected\n\n'));
          }
        }), { headers: { 'content-type': 'text/event-stream' } });
        if (String(input).endsWith('/v1/watchdog/incidents')) incidents.push(JSON.parse(String(init?.body)));
        return jsonResponse({ recorded: true });
      });
      const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
      (adapter as unknown as { handlers: { onMessage: () => Promise<void> } }).handlers = {
        onMessage: () => new Promise<void>(() => undefined)
      };
      const controller = new AbortController();
      const reading = (adapter as unknown as { consumeEventStream(controller: AbortController, onConnected: () => void): Promise<void> })
        .consumeEventStream(controller, () => undefined);
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      stream?.enqueue(encoder.encode(`data: ${JSON.stringify({
        type: 'message', at: '2026-07-15T12:00:00.000Z',
        sourceEventId: 'false_group@g.us_blocked_member@lid', messageKind: 'content',
        normalizedMessage: rpcMessage({ id: 'false_group@g.us_blocked_member@lid' })
      })}\n\n`));
      await vi.advanceTimersByTimeAsync(70_000);
      stream?.enqueue(encoder.encode(': heartbeat\n\n'));
      await vi.advanceTimersByTimeAsync(70_000);
      expect(incidents).toEqual([]);
      controller.abort();
      await reading;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('limits runtime restart after three stream failures (allowed=%s)', async (allowed) => {
    vi.useFakeTimers();
    try {
      const restartRuntime = vi.fn();
      const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/v1/events')
        ? sseResponse([])
        : jsonResponse({ allowed, restartCount: allowed ? 1 : 4 }));
      const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl, restartRuntime });
      const controller = new AbortController();
      const loop = (adapter as unknown as { consumeEventStreamLoop(controller: AbortController, onConnected: () => void): Promise<void> })
        .consumeEventStreamLoop(controller, () => undefined);
      await vi.advanceTimersByTimeAsync(2_000);
      await loop;
      expect(fetchImpl.mock.calls.filter(([input]) => String(input).endsWith('/v1/events'))).toHaveLength(3);
      expect(restartRuntime).toHaveBeenCalledTimes(allowed ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts after three reconnects that open but never deliver a heartbeat', async () => {
    const restartRuntime = vi.fn();
    const incidents: Array<{ kind: string; outcome: string }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/v1/watchdog/incidents')) {
        incidents.push(JSON.parse(String(init?.body)));
        return jsonResponse({ recorded: true });
      }
      if (path.endsWith('/v1/watchdog/restart')) return jsonResponse({ allowed: true, restartCount: 1 });
      return jsonResponse({});
    });
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl, restartRuntime });
    let attempts = 0;
    (adapter as unknown as { consumeEventStream: (_controller: AbortController, connected: () => void) => Promise<void> })
      .consumeEventStream = async (_controller, connected) => {
        attempts += 1;
        connected();
        throw new Error('blocked read');
      };
    await (adapter as unknown as { consumeEventStreamLoop: (controller: AbortController, connected: () => void) => Promise<void> })
      .consumeEventStreamLoop(new AbortController(), () => undefined);
    expect(attempts).toBe(3);
    expect(incidents.filter((item) => item.kind === 'stream_reconnect')).toHaveLength(2);
    expect(restartRuntime).toHaveBeenCalledTimes(1);
  });
});

function openSseResponse(): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(': connected\n\n')); }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    }
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function rpcMessage(overrides: Omit<Partial<NormalizedMessage>, 'timestamp'> & { timestamp?: string | Date }): Record<string, unknown> {
  const message = normalizedMessage({
    ...overrides,
    timestamp: normalizeTestTimestamp(overrides.timestamp)
  });
  return {
    ...message,
    timestamp: message.timestamp.toISOString()
  };
}

function normalizedMessage(overrides: Partial<NormalizedMessage>): NormalizedMessage {
  return {
    id: 'false_group@g.us_msg_member@lid',
    chatId: 'group@g.us',
    authorWid: 'member@lid',
    senderWid: 'member@lid',
    fromMe: false,
    timestamp: new Date('2026-07-15T12:00:00.000Z'),
    type: 'chat',
    body: 'message',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...overrides
  };
}

function normalizeTestTimestamp(value: string | Date | undefined): Date {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string') {
    return new Date(value);
  }
  return new Date('2026-07-15T12:00:00.000Z');
}

function config(): AppConfig {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WABP_ARCHIVE_PUBLIC_URL: '',
    WABP_DEFAULT_SEARXNG_URL: '',
    WHATSAPP_SESSION_ID: 'test-account',
    RUNTIME_BINDING_ID: 'test-binding',
    WHATSAPP_ACCOUNT_ID: 'test-bot',
    WA_AUTH_STRATEGY: 'local',
    WA_LOCAL_AUTH_PATH: '/app/data/wwebjs_auth',
    WA_LINK_METHOD: 'pairing_code',
    WA_PAIRING_PHONE_NUMBER: '',
    WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
    WA_PAIRING_CODE_INTERVAL_MS: 180000,
    WA_WHATSMEOW_DAEMON_URL: 'http://127.0.0.1:32145',
    WA_WHATSMEOW_DAEMON_COMMAND: '/usr/local/bin/wabp-whatsmeow-daemon',
    WA_WHATSMEOW_STORE_DSN: '',
    WA_WHATSMEOW_RESET_AUTH_ON_START: false,
    WA_WEB_FEATURE_IDLE_TIMEOUT_MS: 300000,
    WA_WEB_FEATURE_START_TIMEOUT_MS: 120000,
    WA_TRANSPORT_RAW_ERROR_LOG: 'off',
    WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000,
    WA_REMOTE_AUTH_STORE_MODULE: '',
    WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: 300000,
    APP_HOST: '127.0.0.1',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    PIWIGO_GALLERY_DEFAULT_BASE_URL: '',
    TOPOMARE_OIDC_ISSUER: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
    TOPOMARE_WABP_PROVIDER_NAMESPACE: '',
    TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: '',
    PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
    TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
    TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
    TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2500,
    topomareWabpGalleryServiceOidcClientSecret: '',
    piwigoCalendarPublicationSecret: '',
    topomareMfaWhatsappBearerToken: '',
    topomareMfaWhatsappFingerprintKey: '',
    BOT_INTERNAL_ADMIN_TOKEN: '',
    BOT_INTERNAL_ADMIN_TOKEN_FILE: '',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    MEDIA_STORAGE_DIR: '/app/data/media-storage',
    PLUGIN_INSTALL_DIR: '/app/data/plugin-installations',
    PLUGIN_DATABASE_DIR: '/app/data/plugin-databases',
    WAAPS_INDEX_URL: 'file:///app/.cache/official-plugin-tests/index.json',
    WAAPS_DISABLED: false,
    PLUGIN_SOURCE_INDEX_PATHS: [],
    PLUGIN_ALLOW_SIDELOAD: false,
    PLUGIN_ALLOW_LOCAL_DEV: false,
    PLUGIN_ALLOW_UNVERIFIED_LOAD: false,
    PLUGIN_MAX_PACKAGE_BYTES: 52428800,
    CHAT_ARCHIVE_RETENTION_DAYS: 90,
    LOG_LEVEL: 'silent'
  };
}

import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/platform/config/runtimeConfig';
import { createWhatsmeowTransportProvider } from '../../src/platform/transport/factory';
import {
  TransportGroupNotFoundError,
  TransportProviderUnavailableError
} from '../../src/platform/transport/transportErrors';
import {
  MockTransportAdapter,
  requiredQuotePolicy,
  type NormalizedMessage,
  type TransportMessageObservation
} from '../support/transportTypes';
import { WhatsmeowRpcAdapter, whatsmeowStoreDsn } from '../../src/platform/transport/whatsmeowRpcAdapter';

describe('WhatsmeowRpcAdapter', () => {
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

  it('saves contacts through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.saveContactToAddressBook('new@c.us', 'New Person (Escalada)')).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/contacts/save', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ wid: 'new@c.us', displayName: 'New Person (Escalada)' })
    }));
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

  it('normalizes whatsmeow account JIDs to platform phone WIDs', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      providerId: 'whatsmeow',
      ready: true,
      connected: true,
      userJid: '351920121402:25@s.whatsapp.net'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.getCurrentBotWid()).resolves.toBe('351920121402@c.us');
    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      components: [
        {
          providerId: 'whatsmeow',
          ready: true,
          userWid: '351920121402@c.us'
        }
      ]
    });
  });

  it('reports the stored whatsmeow display name from the start health response', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      providerId: 'whatsmeow',
      ready: true,
      connected: true,
      userJid: '351920121402:25@s.whatsapp.net',
      displayName: 'Magnelson'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const onReady = vi.fn();

    await adapter.start({ onReady });

    expect(onReady).toHaveBeenCalledWith('351920121402@c.us', { displayName: 'Magnelson' });
  });

  it('requests one fresh auth reset when a primary relinker starts', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      providerId: 'whatsmeow',
      ready: false,
      connected: true
    }));
    const adapter = new WhatsmeowRpcAdapter({
      ...config(),
      WA_PAIRING_PHONE_NUMBER: '351920121402',
      WA_WHATSMEOW_RESET_AUTH_ON_START: true
    }, { spawnDaemon: false, fetchImpl });

    await adapter.start({});

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/start', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        emitQr: true,
        resetAuth: true,
        resetPhoneNumber: '351920121402'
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
        userJid: '351920121402@s.whatsapp.net'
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
      botWid: '351920121402:25@s.whatsapp.net',
      displayName: 'Magnelson'
    });

    expect(onReady).toHaveBeenCalledWith('351920121402@c.us', { displayName: 'Magnelson' });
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

  it('sends text with quote and mention context through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'true_group@g.us_reply_bot@lid',
      remoteChatId: 'group@g.us',
      addressMode: 'direct'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendText('group@g.us', 'hello', {
      quotePolicy: requiredQuotePolicy('false_group@g.us_quoted_member@lid'),
      mentionedWids: ['member@lid'],
      waitForServerAck: true
    })).resolves.toMatchObject({
      messageId: 'true_group@g.us_reply_bot@lid',
      ack: 1
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/text', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: 'group@g.us',
        text: 'hello',
        quotedMessageId: 'false_group@g.us_quoted_member@lid',
        quoteRequired: true,
        mentionedWids: ['member@lid']
      })
    }));
  });

  it('sends numbered polls through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      messageId: 'true_group@g.us_poll_bot@lid',
      remoteChatId: 'group@g.us',
      addressMode: 'direct'
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.sendPoll('group@g.us', 'Pick one', ['Alpha', '2) Beta'], {
      allowMultipleAnswers: true
    })).resolves.toMatchObject({ messageId: 'true_group@g.us_poll_bot@lid' });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/send/poll', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: 'group@g.us',
        question: 'Pick one',
        options: ['1) Alpha', '2) Beta'],
        allowMultipleAnswers: true
      })
    }));
  });

  it('validates poll content without Web private probes', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.validatePollContent('Question', ['A'])).resolves.toEqual({
      titleFits: true,
      optionsFit: true,
      limits: {}
    });
    expect(fetchImpl).not.toHaveBeenCalled();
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
        autoSendInviteV4: true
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

  it('deletes messages through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.deleteMessage('false_group@g.us_msg-1_member@lid')).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/messages/delete', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ messageId: 'false_group@g.us_msg-1_member@lid' })
    }));
  });

  it('pins and unpins messages through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });
    const messageId = 'false_group@g.us_AC2B0224262DC714EF515FEBBE786FEE_351928338869@s.whatsapp.net';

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

  it('creates child groups through the daemon RPC API', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({
      chatId: 'child@g.us',
      title: 'Child',
      participants: {}
    }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter.createGroup('Child', ['member@lid'], {
      parentGroupId: 'community@g.us',
      autoSendInviteV4: true,
      memberAddMode: true
    })).resolves.toMatchObject({ chatId: 'child@g.us' });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/groups/create', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        title: 'Child',
        participantWids: ['member@lid'],
        parentGroupId: 'community@g.us',
        autoSendInviteV4: true,
        memberAddMode: true
      })
    }));
  });

  it.each(['linkCommunityGroup', 'unlinkCommunityGroup'] as const)(
    'refuses Baileys-owned %s mutations',
    async (methodName) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }));
    const adapter = new WhatsmeowRpcAdapter(config(), { spawnDaemon: false, fetchImpl });

    await expect(adapter[methodName]('child@g.us', 'community@g.us')).rejects.toThrow(
      `${methodName} (owned by baileys)`
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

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

    await expect(adapter.prepareChatHistoryForArchive('53901889921234@lid', {
      syncWaitMs: 0,
      syncMessageCount: 25,
      oldestMessage: {
        chatId: '53901889921234@lid',
        messageId: 'false_53901889921234@lid_stanza-1',
        fromMe: false,
        timestamp: new Date('2026-06-10T09:00:00.000Z'),
        senderWid: '53901889921234@lid'
      }
    })).resolves.toEqual({
      chatId: '53901889921234@lid',
      historySync: {
        requested: true,
        started: true
      }
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:32145/v1/chats/history-sync', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: '53901889921234@lid',
        count: 25,
        oldestMessage: {
          chatId: '53901889921234@lid',
          messageId: 'false_53901889921234@lid_stanza-1',
          fromMe: false,
          timestamp: '2026-06-10T09:00:00.000Z',
          senderWid: '53901889921234@lid'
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
        interactedAt: '2026-07-15T12:00:00.000Z'
      }
    });

    expect(onPollVote).toHaveBeenCalledWith(expect.objectContaining({
      sourceWaMsgId: 'false_group@g.us_vote-1_member@lid',
      pollWaMsgId: 'true_group@g.us_poll_bot@lid',
      voterWid: 'member@lid',
      interactedAt: new Date('2026-07-15T12:00:00.000Z'),
      selectedOptionIds: ['abc123'],
      selectedOptionNumbers: [1]
    }));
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
        interactedAt: '2026-07-15T12:00:00.000Z'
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
          interactedAt: new Date('2026-07-15T12:00:00.000Z')
        })
      ]
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:32145/v1/polls/true_group%40g.us_poll_bot%40lid/votes',
      expect.objectContaining({ method: 'GET' })
    );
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
      botWid: '351920121402:25@s.whatsapp.net'
    });

    expect(onReady).toHaveBeenCalledWith('351920121402@c.us');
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
    const provider = createWhatsmeowTransportProvider(new MockTransportAdapter(), 'full', 'hybrid');

    expect(provider.capabilities.has('getGroupParticipants')).toBe(true);
    expect(provider.capabilities.has('getChatMessages')).toBe(true);
    expect(provider.capabilities.has('sendText')).toBe(true);
    expect(provider.capabilities.has('sendPoll')).toBe(true);
    expect(provider.capabilities.has('sendMedia')).toBe(true);
    expect(provider.capabilities.has('sendDocument')).toBe(true);
    expect(provider.capabilities.has('downloadMedia')).toBe(true);
    expect(provider.capabilities.has('saveContactToAddressBook')).toBe(true);
    expect(provider.capabilities.has('setAccountDisplayName')).toBe(true);
    expect(provider.capabilities.has('getQuotedMessageChain')).toBe(true);
    expect(provider.capabilities.has('deleteMessage')).toBe(true);
    expect(provider.capabilities.has('pinMessage')).toBe(true);
    expect(provider.capabilities.has('unpinMessage')).toBe(true);
    expect(provider.capabilities.has('getCurrentBotWid')).toBe(true);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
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
    WHATSAPP_SESSION_ID: 'test-account',
    RUNTIME_BINDING_ID: 'test-binding',
    WHATSAPP_ACCOUNT_ID: 'test-bot',
    WA_AUTH_STRATEGY: 'local',
    WA_LOCAL_AUTH_PATH: '/app/data/wwebjs_auth',
    WA_LINK_METHOD: 'pairing_code',
    WA_PAIRING_PHONE_NUMBER: '',
    WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
    WA_PAIRING_CODE_INTERVAL_MS: 180000,
    WA_PRIMARY_TRANSPORT_PROVIDER: 'whatsmeow',
    WA_WHATSMEOW_DAEMON_URL: 'http://127.0.0.1:32145',
    WA_WHATSMEOW_DAEMON_COMMAND: '/usr/local/bin/wabp-whatsmeow-daemon',
    WA_WHATSMEOW_STORE_DSN: '',
    WA_WHATSMEOW_RESET_AUTH_ON_START: false,
    WA_WEB_FEATURE_IDLE_TIMEOUT_MS: 300000,
    WA_TRANSPORT_RAW_ERROR_LOG: 'off',
    WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000,
    WA_REMOTE_AUTH_STORE_MODULE: '',
    WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: 300000,
    APP_HOST: '127.0.0.1',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    PIWIGO_GALLERY_DEFAULT_BASE_URL: '',
    PIWIGO_GALLERY_DEFAULT_BOT_SECRET: '',
    PIWIGO_GALLERY_DEFAULT_BOT_SECRET_FILE: '',
    PIWIGO_GALLERY_ACCOUNT_PROFILE_URL: '',
    BOT_INTERNAL_ADMIN_TOKEN: '',
    BOT_INTERNAL_ADMIN_TOKEN_FILE: '',
    SECRET_PROVIDER: 'local',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    VAULT_ADDR: '',
    VAULT_TOKEN: '',
    VAULT_TRANSIT_KEY: 'wa-bot',
    MEDIA_STORAGE_DIR: '/app/data/media-storage',
    PLUGIN_INSTALL_DIR: '/app/data/plugin-installations',
    PLUGIN_DATABASE_DIR: '/app/data/plugin-databases',
    PLUGIN_OFFICIAL_REGISTRY_URL: 'file:///app/src/plugins/official-catalog/index.json',
    PLUGIN_DISABLE_OFFICIAL_REGISTRY: false,
    PLUGIN_REGISTRY_INDEX_PATHS: [],
    PLUGIN_ALLOW_SIDELOAD: false,
    PLUGIN_ALLOW_LOCAL_DEV: false,
    PLUGIN_ALLOW_UNVERIFIED_LOAD: false,
    PLUGIN_MAX_PACKAGE_BYTES: 52428800,
    PLUGIN_TRUSTED_PUBLIC_KEYS_JSON: '[]',
    CHAT_ARCHIVE_RETENTION_DAYS: 90,
    LOG_LEVEL: 'silent'
  };
}

import { describe, expect, it, vi } from 'vitest';
import { archiveSendQuoteResolver } from '../src/platform/chatArchive/archiveSendQuote';
import { WhatsmeowRpcAdapter } from '../src/platform/transport/whatsmeowRpcAdapter';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import { logger } from '../src/platform/logging/logger';
import { requiredQuotePolicy } from '../src/platform/transport/transportTypes';

const config = { WA_WHATSMEOW_DAEMON_URL: 'http://127.0.0.1:32145' } as AppConfig;
const pn = '222@s.whatsapp.net';
const requestedId = `true_${pn}_orig`;
const archived = {
  messageId: 'true_888@lid_orig',
  chatId: '888@lid',
  authorWid: '999@lid',
  fromMe: true,
  messageType: 'document',
  hasMedia: true,
  body: 'Original caption'
};

describe('archive quote resolver', () => {
  it('uses one binding-scoped query and attaches the stored PN/LID match at the RPC boundary', async () => {
    const raw = vi.fn(async (..._query: unknown[]) => [{ ...archived, blocked: false }]);
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ messageId: 'true_222@s.whatsapp.net_reply' }));
    const adapter = new WhatsmeowRpcAdapter(config, {
      spawnDaemon: false,
      fetchImpl,
      resolveSendQuote: archiveSendQuoteResolver({ $queryRaw: raw } as never, 'binding-a')
    });
    await adapter.sendText(pn, 'Reply', { quotePolicy: requiredQuotePolicy(requestedId) });
    await adapter.sendText(pn, 'Plain message');

    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls[0]?.slice(1)).toEqual(expect.arrayContaining(['binding-a', requestedId, 'orig', 4096]));
    const rpcBody = (call: number) => JSON.parse(String(fetchImpl.mock.calls[call]?.[1]?.body));
    expect(rpcBody(0)).toMatchObject({ quotedMessageId: requestedId, quoteRequired: true, quoteSnapshot: archived });
    expect(rpcBody(1)).not.toHaveProperty('quoteSnapshot');
  });

  it('rejects a required suppressed quote before calling even an older daemon', async () => {
    const raw = vi.fn(async () => [{ ...archived, blocked: true }]);
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config, {
      spawnDaemon: false,
      fetchImpl,
      resolveSendQuote: archiveSendQuoteResolver({ $queryRaw: raw } as never, 'binding-a')
    });
    await expect(adapter.sendText(pn, 'Reply', { quotePolicy: requiredQuotePolicy(requestedId) }))
      .rejects.toMatchObject({ certainty: 'not_sent', message: expect.stringContaining('Nothing was sent') });
    expect(raw).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('logs a failed lookup and still refuses to send a required quote', async () => {
    const error = new Error('Archive query failed');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new WhatsmeowRpcAdapter(config, {
      spawnDaemon: false,
      fetchImpl,
      resolveSendQuote: vi.fn().mockRejectedValue(error)
    });
    try {
      await expect(adapter.sendText(pn, 'Reply', { quotePolicy: requiredQuotePolicy(requestedId) }))
        .rejects.toMatchObject({ certainty: 'not_sent' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith({ error }, 'Could not resolve the archived send quote');
    } finally {
      warn.mockRestore();
    }
  });

  it('omits a suppressed optional quote and reports the omission in the receipt', async () => {
    const raw = vi.fn(async () => [{ ...archived, blocked: true }]);
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ messageId: 'reply' }));
    const adapter = new WhatsmeowRpcAdapter(config, {
      spawnDaemon: false,
      fetchImpl,
      resolveSendQuote: archiveSendQuoteResolver({ $queryRaw: raw } as never, 'binding-a')
    });
    await expect(adapter.sendText(pn, 'Reply', { quotedMessageId: requestedId }))
      .resolves.toMatchObject({ messageId: 'reply', quoteDropped: true });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({ chatId: pn, text: 'Reply' });
  });

  it('keeps the existing native content RPC and supplies its required snapshot', async () => {
    const raw = vi.fn(async () => [{ ...archived, blocked: false }]);
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ providerMessageId: 'reply' }));
    const adapter = new WhatsmeowRpcAdapter(config, {
      spawnDaemon: false,
      fetchImpl,
      resolveSendQuote: archiveSendQuoteResolver({ $queryRaw: raw } as never, 'binding-a')
    });
    const location = { kind: 'location' as const, latitude: 38, longitude: -9, quotedMessageId: requestedId, quoteRequired: true };
    await adapter.operateChat(pn, location);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://127.0.0.1:32145/v1/chats/operate');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ ...location, quoteSnapshot: archived });
  });
});

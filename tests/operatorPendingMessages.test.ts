import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT } from '../src/platform/chatArchive/chatArchiveHtmlEnhancement';
import { CHAT_ARCHIVE_PENDING_FRAME_SCRIPT } from '../src/platform/chatArchive/chatArchivePendingFrame';
import { previewOperatorMessage } from '../src/platform/operatorConsole/operatorPendingMessage';
import { createPendingSends } from '../src/platform/operatorConsole/client/src/pages/whatsapp/usePendingSends';
import { mayRetryOperatorSend } from '../src/platform/outbox/outboxService';
import { TransportDeliveryError } from '../src/platform/transport/transportErrors';

const firstChat = { runtimeBindingId: 'sending-bot', chatId: '100@g.us' };
const secondChat = { ...firstChat, chatId: '200@g.us' };
const preview = { kind: 'text', text: 'Same text' };
const queued = { ...preview, requestId: 'a', createdAt: 100, status: 'pending' as const, outboxId: 'outbox-a' };

describe('pending operator messages', () => {
  it('uses the same model for all composer placeholders and retains the quote', () => {
    expect(previewOperatorMessage({ kind: 'text', text: '*See* <you>', quotedMessageId: 'msg' }, { author: 'Ana', text: 'Hello' }))
      .toEqual({ kind: 'text', text: '*See* <you>', quote: { author: 'Ana', text: 'Hello' } });
    expect(previewOperatorMessage({ kind: 'media', caption: 'Ridge' })).toEqual({ kind: 'media', text: 'Ridge' });
    expect(previewOperatorMessage({ kind: 'media', voice: true })).toEqual({ kind: 'voice', text: '' });
    expect(previewOperatorMessage({ kind: 'poll', question: 'When?' })).toEqual({ kind: 'poll', text: 'When?' });
    expect(previewOperatorMessage({ kind: 'contacts' })).toEqual({ kind: 'contacts', text: '' });
    expect(previewOperatorMessage({ kind: 'album', itemCaptions: [{ caption: 'Front' }, {}, { caption: 'Back' }] }))
      .toEqual({ kind: 'album', text: 'Front\nBack' });
  });

  it('keeps an optimistic message scoped to its original sender and chat when switching, and reloads from delivery', () => {
    const store = createPendingSends(vi.fn());
    const send = store.begin(firstChat, 'a', preview);
    expect(store.list(firstChat)).toMatchObject([{ requestId: 'a', status: 'pending' }]);
    expect(store.list(secondChat)).toEqual([]);
    expect(store.list({ ...firstChat, runtimeBindingId: 'other-bot' })).toEqual([]);
    send.queued('outbox-a');
    expect(store.list(firstChat)).toMatchObject([{ requestId: 'a', outboxId: 'outbox-a' }]);
    const reloaded = createPendingSends(vi.fn());
    reloaded.merge(firstChat, [queued]);
    expect(reloaded.list(firstChat)).toEqual([queued]);
    expect(reloaded.list(secondChat)).toEqual([]);
  });

  it('does not resurrect a message whose archive row arrived before the request answered', () => {
    const store = createPendingSends(vi.fn());
    const first = store.begin(firstChat, 'a', preview);
    store.begin(firstChat, 'b', preview);
    store.settle(firstChat, 'a');
    first.queued('outbox-a');
    store.merge(firstChat, [queued]);
    expect(store.list(firstChat).map(row => row.requestId)).toEqual(['b']);
  });

  it('keeps failures with their reason until dismissed', () => {
    const store = createPendingSends(vi.fn());
    store.merge(firstChat, [{ ...queued, status: 'failed', reason: 'WhatsApp refused the message', canRetry: true }]);
    expect(store.list(firstChat)).toMatchObject([{ status: 'failed', reason: 'WhatsApp refused the message', canRetry: true }]);
    store.settle(firstChat, 'a');
    store.merge(firstChat, [queued]);
    expect(store.list(firstChat)).toEqual([]);
  });

  it('retries only proven no-send results from operations that cannot have published a partial message', () => {
    const refused = new TransportDeliveryError('refused', 'not_sent', 'delivery_rejected');
    const unknown = new TransportDeliveryError('timeout', 'unknown', 'delivery_unknown');
    const text = { kind: 'text' as const, text: 'Hello' };
    expect(mayRetryOperatorSend(text, refused)).toBe(true);
    expect(mayRetryOperatorSend(text, unknown)).toBe(false);
    expect(mayRetryOperatorSend(text, new Error('ordinary error'))).toBe(false);
    expect(mayRetryOperatorSend({ ...text, text: 'a'.repeat(8000) }, refused)).toBe(false);
    expect(mayRetryOperatorSend({ kind: 'album', attachmentIds: ['a', 'b'] }, refused)).toBe(false);
  });

  it('waits three seconds before explaining a restarting or offline bot', () => {
    const hint = { textContent: '' };
    let now = 100;
    const frame = runInNewContext(`
      ${CHAT_ARCHIVE_PENDING_FRAME_SCRIPT}
      ({ rows: pendingRows, nodes: pendingNodes, update: bot => { pendingBot = bot; updatePendingWaiting(); } })
    `, { root: { lang: 'en' }, Date: { now: () => now }, clearTimeout: vi.fn(), setTimeout: vi.fn() });
    frame.rows.set('a', queued);
    frame.nodes.set('a', { querySelector: () => hint });
    frame.update('restarting');
    expect(hint.textContent).toBe('');
    now = 3099;
    frame.update('restarting');
    expect(hint.textContent).toBe('');
    now = 3100;
    frame.update('restarting');
    expect(hint.textContent).toBe('Waiting for the bot to restart');
    frame.update('offline');
    expect(hint.textContent).toBe('Waiting for the bot to come online');
    frame.update('ready');
    expect(hint.textContent).toBe('');
  });

  it('matches frame rows by request ID or provider stanza ID and ignores equal text', () => {
    const postMessage = vi.fn();
    const frame = runInNewContext(`
      ${CHAT_ARCHIVE_PENDING_FRAME_SCRIPT}
      ({ rows: pendingRows, match: matchPending })
    `, { root: { lang: 'en' }, window: { parent: { postMessage } } });
    const row = (context: object) => ({ dataset: { archiveMenuContext: JSON.stringify(context) } });
    frame.rows.set('a', { ...queued, providerMessageId: 'true_100@g.us_FIRST' });
    frame.rows.set('b', { ...queued, requestId: 'b' });
    frame.match(row({ fromMe: true, text: 'Same text', providerKey: 'OTHER' }));
    expect(frame.rows.size).toBe(2);
    frame.match(row({ fromMe: false, providerKey: 'FIRST' }));
    expect(frame.rows.size).toBe(2);
    frame.match(row({ fromMe: true, providerKey: 'FIRST' }));
    expect([...frame.rows.keys()]).toEqual(['b']);
    frame.match(row({ fromMe: true, requestId: 'b' }));
    expect(frame.rows.size).toBe(0);
    expect(postMessage.mock.calls.map(([event]) => event.requestId)).toEqual(['a', 'b']);
    expect(() => new Function(CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT)).not.toThrow();
  });
});

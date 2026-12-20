import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { ARCHIVE_DELIVERY_FRAME_SCRIPT } from '../src/platform/chatArchive/chatArchiveDeliveryFrame';
import { CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT, CHAT_ARCHIVE_LATEST_SCROLL_SCRIPT } from '../src/platform/chatArchive/chatArchiveHtmlEnhancement';
import { CHAT_ARCHIVE_PENDING_FRAME_SCRIPT } from '../src/platform/chatArchive/chatArchivePendingFrame';
import { pendingMessageRetentionMs, previewOperatorMessage } from '../src/platform/operatorConsole/operatorPendingMessage';
import { createPendingSends } from '../src/platform/operatorConsole/client/src/pages/whatsapp/usePendingSends';
import { mayRetryOperatorSend } from '../src/platform/outbox/outboxService';
import { TransportDeliveryError } from '../src/platform/transport/transportErrors';

const firstChat = { runtimeBindingId: 'sending-bot', chatId: '100@g.us' };
const secondChat = { ...firstChat, chatId: '200@g.us' };
const preview = { kind: 'text', text: 'Same text' };
const queued = { ...preview, requestId: 'a', createdAt: 100, status: 'pending' as const, outboxId: 'outbox-a' };

class FrameNode {
  className = '';
  textContent = '';
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: FrameNode[] = [];
  remove = vi.fn();
  append(...nodes: FrameNode[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: FrameNode[]) { this.children = nodes; }
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  cloneNode() { return this; }
  isEqualNode(other: FrameNode | null) { return this === other; }
  addEventListener() {}
  querySelector() { return null; }
}

describe('pending operator messages', () => {
  it.each([
    ['reader', CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT],
    ['latest scroll', CHAT_ARCHIVE_LATEST_SCROLL_SCRIPT],
    ['pending messages', CHAT_ARCHIVE_PENDING_FRAME_SCRIPT],
    ['delivery updates', ARCHIVE_DELIVERY_FRAME_SCRIPT]
  ])('keeps closing document and script tags out of the %s script', (_name, script) => {
    expect(script.match(/<\/(?:body|head|html|script)/giu)).toBeNull();
  });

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
    store.merge(firstChat, [{ ...queued, createdAt: Date.now(), status: 'failed', reason: 'WhatsApp refused the message', canRetry: true }]);
    expect(store.list(firstChat)).toMatchObject([{ status: 'failed', reason: 'WhatsApp refused the message', canRetry: true }]);
    store.settle(firstChat, 'a');
    store.merge(firstChat, [queued]);
    expect(store.list(firstChat)).toEqual([]);
  });

  it('remembers settled sends after browser closure, scopes them, and prunes old entries', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const store = createPendingSends(vi.fn());
      const failed = { ...queued, createdAt: now, status: 'failed' as const };
      store.merge(firstChat, [failed]);
      store.settle(firstChat, failed.requestId);
      const unopened = createPendingSends(vi.fn());
      unopened.merge(firstChat, [failed]);
      unopened.merge(secondChat, [failed]);
      unopened.merge({ ...firstChat, runtimeBindingId: 'other' }, [failed]);
      expect(unopened.list(firstChat)).toEqual([]);
      expect(unopened.list(secondChat)).toEqual([failed]);
      expect(unopened.list({ ...firstChat, runtimeBindingId: 'other' })).toEqual([failed]);
      clock.mockReturnValue(now + pendingMessageRetentionMs + 1);
      createPendingSends(vi.fn()).list(firstChat);
      expect(storage.size).toBe(0);
      expect(unopened.list(secondChat)).toEqual([]);
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('consumes only the original draft once the queue or archive confirms it or the operator dismisses it', () => {
    const store = createPendingSends(vi.fn());
    const consume = vi.fn();
    const failed = store.begin(firstChat, 'a', preview, undefined, consume);
    failed.failed(new Error('Queue unavailable'));
    expect(consume).not.toHaveBeenCalled();
    store.merge(firstChat, [queued]);
    expect(consume).toHaveBeenCalledOnce();
    store.settle(firstChat, 'a');
    expect(consume).toHaveBeenCalledOnce();
    store.begin(firstChat, 'b', preview, undefined, consume).failed(new Error('Queue unavailable'));
    store.settle(firstChat, 'b');
    expect(consume).toHaveBeenCalledTimes(2);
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

  it.each([['en', 'Sent'], ['pt-PT', 'Enviada']])('draws a single sent tick with the %s label after sending', (lang, label) => {
    const quotedText = Object.assign(new FrameNode(), { textContent: 'Quoted text' });
    const bodyText = Object.assign(new FrameNode(), { textContent: 'Same text' });
    const parseFromString = vi.fn()
      .mockReturnValueOnce({ body: { childNodes: [quotedText] } })
      .mockReturnValueOnce({ body: { childNodes: [bodyText] } });
    const importNode = vi.fn((node: FrameNode) => node);
    const paint = runInNewContext(`${CHAT_ARCHIVE_PENDING_FRAME_SCRIPT}\npaintPending`, {
      root: { lang }, document: { createElement: () => new FrameNode(), importNode }, clock: { format: () => '12:00' },
      DOMParser: class { parseFromString = parseFromString; },
      arrangeConversationRow: vi.fn()
    });
    const entry = new FrameNode();
    const avatar = new FrameNode();
    avatar.className = 'avatar avatar-fallback';
    paint(entry, { ...queued, textHtml: '<strong>Same text</strong>', status: 'sent',
      quote: { author: 'Ana', textHtml: '<em>Quoted text</em>' } }, { name: 'Mara', avatar });
    const [bubble, renderedAvatar] = entry.children[1]!.children;
    expect(entry.dataset.archiveSpeaker).toBe('own');
    expect(bubble?.children[0]?.children[0]?.textContent).toBe('Mara');
    expect(renderedAvatar).toBe(avatar);
    expect(parseFromString.mock.calls).toEqual([
      ['<body><em>Quoted text</em>', 'text/html'], ['<body><strong>Same text</strong>', 'text/html']
    ]);
    expect(importNode.mock.calls).toEqual([[quotedText, true], [bodyText, true]]);
    expect(bubble?.children[1]?.children[1]?.children).toEqual([quotedText]);
    expect(bubble?.children[2]?.children).toEqual([bodyText]);
    expect(bubble?.children.at(-1)).toMatchObject({
      className: 'archive-delivery', dataset: { status: 'sent' }, attributes: { role: 'img', 'aria-label': label }
    });
  });

  it('matches frame rows by request ID or provider stanza ID and ignores equal text', () => {
    const postMessage = vi.fn();
    const frame = runInNewContext(`
      ${CHAT_ARCHIVE_PENDING_FRAME_SCRIPT}
      ({ rows: pendingRows, match: matchPending })
    `, { root: { lang: 'en' }, window: { parent: { postMessage } } });
    const tick = { dataset: {}, hidden: true, setAttribute: vi.fn() };
    const row = (context: object) => ({ dataset: { archiveMenuContext: JSON.stringify(context) },
      querySelector: () => tick.hidden ? tick : null });
    frame.rows.set('a', { ...queued, providerMessageId: 'true_100@g.us_FIRST' });
    frame.rows.set('b', { ...queued, requestId: 'b', kind: 'album', status: 'sent', providerMessageId: 'PARENT' });
    frame.match(row({ fromMe: true, text: 'Same text', providerKey: 'OTHER' }));
    expect(frame.rows.size).toBe(2);
    frame.match(row({ fromMe: false, providerKey: 'FIRST' }));
    expect(frame.rows.size).toBe(2);
    frame.match(row({ fromMe: true, providerKey: 'FIRST' }));
    expect([...frame.rows.keys()]).toEqual(['b']);
    expect(tick).toMatchObject({ dataset: { status: 'sent' }, hidden: false });
    expect(tick.setAttribute).toHaveBeenCalledWith('aria-label', 'Sent');
    frame.match(row({ fromMe: true, requestId: 'b', providerKey: 'PHOTO' }));
    expect(frame.rows.size).toBe(0);
    expect(postMessage.mock.calls.map(([event]) => event.requestId)).toEqual(['a', 'b']);
    expect(() => new Function(CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT)).not.toThrow();
  });

  it.each(['sent', 'failed'] as const)('hides an album on its first photo and handles eventual %s delivery', status => {
    const store = createPendingSends(vi.fn());
    const postMessage = vi.fn((event: { type: string; requestId: string }) => {
      if (event.type === 'match') store.settle(firstChat, event.requestId);
    });
    const photo = { dataset: { archiveMenuContext: JSON.stringify({ fromMe: true, requestId: 'a', providerKey: 'PHOTO' }) },
      querySelector: () => null };
    const entries = [photo];
    const frame = runInNewContext(`
      ${CHAT_ARCHIVE_PENDING_FRAME_SCRIPT}
      ({ rows: pendingRows, nodes: pendingNodes, match: matchPending, sync: syncPending })
    `, {
      root: { lang: 'en' }, window: { parent: { postMessage } }, followChat: true, entries,
      pages: [{ querySelector: () => ({}) }], state: { page: 1 }, latestScroll: { shouldFollow: () => false },
      document: { createElement: () => new FrameNode() }, clock: { format: () => '12:00' },
      DOMParser: class { parseFromString() { return { body: { childNodes: [] } }; } },
      arrangeConversationRow: vi.fn(), insertTimelineEntry: vi.fn(), groupConversation: vi.fn(), clearTimeout: vi.fn()
    });
    const album = { ...queued, kind: 'album', createdAt: Date.now() };
    store.merge(firstChat, [album]);
    frame.rows.set('a', album);
    const placeholder = new FrameNode();
    frame.nodes.set('a', placeholder);

    frame.match(photo);
    expect(placeholder.remove).toHaveBeenCalledOnce();
    expect(postMessage).not.toHaveBeenCalled();
    expect(store.list(firstChat)).toMatchObject([{ requestId: 'a', status: 'pending' }]);
    const sync = () => frame.sync({ rows: store.list(firstChat).map(row => ({ ...row, textHtml: row.text })) });
    sync();
    expect(frame.nodes.size).toBe(0);

    const refused = new TransportDeliveryError('Second photo refused', 'not_sent', 'delivery_rejected');
    const outcome = status === 'sent' ? { providerMessageId: 'PARENT' } : { reason: refused.message,
      canRetry: mayRetryOperatorSend({ kind: 'album', attachmentIds: ['a', 'b'] }, refused) };
    store.merge(firstChat, [{ ...album, status, ...outcome }]);
    sync();
    if (status === 'sent') {
      expect(store.list(firstChat)).toEqual([]);
      expect(frame.nodes.size).toBe(0);
    } else {
      expect(store.list(firstChat)).toMatchObject([{ status: 'failed', reason: refused.message, canRetry: false }]);
      const failure = frame.nodes.get('a').children[1].children[0].children.at(-1);
      expect(failure.children.slice(0, 2).map((node: FrameNode) => node.textContent)).toEqual(['Send failed', refused.message]);
      expect(failure.children[2].children.map((node: FrameNode) => node.textContent)).toEqual(['Dismiss']);
      expect(postMessage).not.toHaveBeenCalled();
    }
  });
});

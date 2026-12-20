import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { Page } from 'puppeteer';
import { createHash } from 'node:crypto';
import {
  chatArchiveReactionLineKey,
  chatArchiveReactionPersonToken,
  assertChatArchiveExportRenderCharacters,
  assertChatArchiveExportSize,
  assertChatArchiveHtmlSetBufferSize,
  ChatArchiveExportMessageLimitError,
  ChatArchiveExportRenderLimitError,
  ChatArchiveExportService,
  ChatArchiveExportTooLargeError,
  MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS,
  MAX_CHAT_ARCHIVE_HTML_SET_BUFFER_BYTES,
  type ChatArchiveExportSummary,
  type ChatArchiveSearchResult
} from '../src/platform/chatArchive';
import { enableComposerFileBridge } from '../src/platform/operatorConsole/client/src/pages/whatsapp/composerFiles';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../src/platform/transport/transportFileLoader';

describe('ChatArchiveExportService', () => {
  it.runIf(process.env.TEST_NEWCOMER_PDF === '1')('prints a real newcomer PDF across a part boundary', async () => {
    const rows = Array.from({ length: 5747 }, (_, i) => message('Boas-vindas ' + i, {
      searchDocumentId: String(i), waMsgId: String(i), timestamp: new Date(1700000000000 + i * 1000)
    }));
    const exporter = new ChatArchiveExportService({
      listChats: async () => [], listMessages: async () => rows
    } as never, { canReadChat: async () => true } as never);
    const set = await exporter.exportChatSet({ actorWid: 'member@c.us', chatId: 'group@g.us',
      format: 'pdf', maxBytes: 10000000, overflowStrategy: 'truncate_oldest' });
    expect(set.documents.map(d => d.messageCount)).toEqual([800,800,800,800,800,800,800,147]);
    expect(set.documents.every(d => d.buffer.subarray(0,5).toString() === '%PDF-')).toBe(true);
  }, 90000);

  it('renders the newcomer PDF in bounded parts without losing messages', async () => {
    const rows = Array.from({ length: 5747 }, (_, i) => message('row-' + i, {
      searchDocumentId: String(i).padStart(6, '0'), waMsgId: String(i).padStart(6, '0'), timestamp: new Date(1700000000000 + Math.floor(i / 3) * 1000)
    }));
    const renderer = vi.fn(async (html: string) => Buffer.from(String(html.length)));
    const exporter = new ChatArchiveExportService({
      listChats: async () => [], listMessages: async () => rows
    } as never, { canReadChat: async () => true } as never, renderer);
    const set = await exporter.exportChatSet({ actorWid: 'member@c.us', chatId: 'group@g.us',
      format: 'pdf', maxBytes: 10000000, overflowStrategy: 'truncate_oldest' });
    expect(set.documents).toHaveLength(8);
    expect(set.documents.reduce((n, d) => n + d.messageCount, 0)).toBe(rows.length);
    expect(set.documents.every(d => d.messageCount <= 800)).toBe(true);
    expect(renderer.mock.calls.flatMap(([html]) => html.match(/row-\d+/g) ?? [])).toEqual(rows.map((_, i) => 'row-' + i));
  }, 30000);
  it('keeps the correct avatars when a live page has a different author order', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const actors = ['Alex', 'Blair', 'Casey', 'Robin'];
    const avatarDataUrls = new Map(actors.map((name) => [
      name, `data:image/png;base64,${Buffer.from(name).toString('base64')}`
    ]));
    const identity = (name: string) => ({ identityId: name, displayName: name, wids: [], lids: [], aliases: [] });
    const row = (id: string, author: string, second: number, reactions: ChatArchiveSearchResult['reactions'] = []) => message(id, {
      searchDocumentId: id, waMsgId: id, timestamp: new Date(Date.UTC(2026, 10, 28, 0, 0, second)),
      authorIdentity: identity(author), reactions
    });
    const render = async (messages: ChatArchiveSearchResult[]) => (await service.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Live avatars', format: 'html', presentation: 'embedded',
      deferredMedia: true, messages, avatarDataUrls
    })).buffer.toString('utf8');
    const initial = await render([row('one', 'Alex', 1), row('two', 'Blair', 2)]);
    const arrivals = await render([
      row('three', 'Blair', 3, [{
        sourceMessageId: 'reaction-three', reactorWid: 'robin@c.us', reactorIdentity: identity('Robin'),
        emoji: '👍', removed: false, timestamp: new Date(Date.UTC(2026, 10, 28, 0, 0, 6))
      }]),
      row('four', 'Alex', 4), row('five', 'Casey', 5)
    ]);
    const expected = (name: string) => `url("${avatarDataUrls.get(name)}")`;
    await withArchiveHtmlPage(initial, async (page) => {
      const avatar = (id: string) => page.$eval(
        `[data-archive-message-id="${id}"] .avatar-image`, node => getComputedStyle(node).backgroundImage
      );
      expect(await avatar('one')).toBe(expected('Alex'));
      expect(await avatar('two')).toBe(expected('Blair'));
      await page.evaluate((html) => {
        const channel = { channel: 'topomare.archive', version: 1 };
        window.postMessage({ ...channel, type: 'host-ready' }, '*');
        window.postMessage({ ...channel, type: 'append-live', requestId: 1, html, previousHeadId: 'two' }, '*');
      }, arrivals);
      await page.waitForSelector('[data-archive-message-id="five"]');
      expect(await avatar('three')).toBe(expected('Blair'));
      expect(await avatar('four')).toBe(expected('Alex'));
      expect(await avatar('five')).toBe(expected('Casey'));
      expect(await page.$eval('[data-archive-message-kind="reaction-event"] .avatar-image',
        node => getComputedStyle(node).backgroundImage)).toBe(expected('Robin'));
      expect(await avatar('one')).toBe(expected('Alex'));
      expect(await avatar('two')).toBe(expected('Blair'));
    });
  });

  it.each(['asc', 'desc'] as const)('inserts late messages chronologically in %s order without losing the reading anchor', async order => {
    const exporter = new ChatArchiveExportService({} as never, {} as never);
    const start = Date.UTC(2026, 11, 18, 23, 55);
    const rows = (items: Array<[string, number]>) => items.map(([id, minute]) => message(`${id}\n`.repeat(24), {
      searchDocumentId: id, waMsgId: id, authorWid: '9001@lid',
      timestamp: new Date(start + minute * 60_000)
    }));
    const render = async (items: Array<[string, number]>) => (await exporter.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Late archive rows', format: 'html', presentation: 'embedded',
      order, deferredMedia: true, messages: rows(items)
    })).buffer.toString('utf8');
    const initial = (await render([['a', 0], ['c', 2], ['e', 5], ['g', 6], ['i', 7]]))
      .replace('<html ', `<html data-archive-follow-latest="true" data-archive-unread-marker="${start + 5 * 60_000}" data-archive-unread-count="2" `);
    const arrivals = await render([['b', 1], ['d', 2], ['f', 5], ['j', 8]]);
    await withArchiveHtmlPage(initial, async page => {
      await page.setViewport({ width: 900, height: 600 });
      const readAnchor = await page.evaluate(async () => {
        window.postMessage({ channel: 'topomare.archive', version: 1, type: 'host-ready' }, '*');
        await new Promise(resolve => setTimeout(resolve, 50));
        const entry = document.querySelector('[data-archive-message-id="e"]')!;
        window.scrollTo(0, window.scrollY + entry.getBoundingClientRect().top + 8);
        return entry.getBoundingClientRect().top;
      });
      await page.evaluate(html => window.postMessage({
        channel: 'topomare.archive', version: 1, type: 'append-live', requestId: 1, html, previousHeadId: 'i'
      }, '*'), arrivals);
      await page.waitForSelector('[data-archive-message-id="j"]');
      const observed = await page.evaluate(() => ({
        ids: [...document.querySelectorAll<HTMLElement>('.archive-message-page-entries [data-archive-message-id]')]
          .map(node => node.dataset.archiveMessageId),
        anchor: document.querySelector('[data-archive-message-id="e"]')!.getBoundingClientRect().top,
        days: [...document.querySelectorAll('.archive-timeline-entry .day:not([hidden])')].length,
        grouped: !document.querySelector('[data-archive-message-id="d"] .archive-message-row')?.hasAttribute('data-run-first')
          || !document.querySelector('[data-archive-message-id="c"] .archive-message-row')?.hasAttribute('data-run-first'),
        unread: document.querySelector('[role="separator"]')?.textContent,
        live: [...document.querySelectorAll('.archive-live-divider')].some(node => node.textContent === 'New messages')
      }));
      const expected = 'abcdefghij'.replace('h', '').split('');
      expect(observed.ids).toEqual(order === 'asc' ? expected : expected.reverse());
      expect(Math.abs(observed.anchor - readAnchor)).toBeLessThan(2);
      expect(observed.days).toBe(2);
      expect(observed.grouped).toBe(true);
      expect(observed.unread).toBe('New messages (2)');
      expect(observed.live).toBe(true);
    });
  });

  it('replaces an optimistic bubble by its exact request ID as the archive arrives', async () => {
    const exporter = new ChatArchiveExportService({} as never, {} as never);
    const render = async (id: string, requestId?: string) => (await exporter.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Pending message', format: 'html', presentation: 'embedded', order: 'asc', deferredMedia: true,
      messages: [message('*Same* <text>', { searchDocumentId: id, waMsgId: 'provider-' + id, fromMe: true })],
      embeddedOwnMessageIds: new Set([id]),
      operatorMessageContexts: new Map([[id, { fromMe: true, senderName: 'Bot', providerMessageId: 'provider-' + id, requestId }]])
    })).buffer.toString('utf8');
    const initial = (await render('old')).replace('<html ', '<html data-archive-follow-latest="true" ');
    const archived = await render('real', 'first');
    await withArchiveHtmlPage(initial, async page => {
      const row = { status: 'pending', kind: 'text', createdAt: Date.now() - 3100, textHtml: ' <strong>Same</strong> &lt;text&gt;',
        quote: { author: 'Ana', textHtml: '\nQuoted message content' } };
      await page.evaluate(row => {
        window.postMessage({ channel: 'topomare.archive', version: 1, type: 'host-ready' }, '*');
        window.postMessage({ channel: 'wabp.archive-pending', type: 'pending', bot: 'restarting',
          rows: [{ ...row, requestId: 'first' }, { ...row, requestId: 'second' }] }, '*');
      }, row);
      const pending = '[data-archive-pending="first"]';
      await page.waitForSelector(pending);
      expect(await page.$eval(pending + ' .archive-pending-wait', node => node.textContent)).toBe('Waiting for the bot to restart');
      expect(await page.$eval(pending + ' .body', node => node.textContent)).toBe(' Same <text>');
      expect(await page.$eval(pending + ' .quote-text', node => node.textContent)).toBe('\nQuoted message content');
      await page.evaluate(html => window.postMessage({
        channel: 'topomare.archive', version: 1, type: 'append-live', html, requestId: 1, previousHeadId: 'old'
      }, '*'), archived);
      await page.waitForSelector('[data-archive-message-id="real"]');
      expect(await page.$(pending)).toBeNull();
      expect(await page.$$eval('[data-archive-pending]', nodes => nodes.map(node => node.getAttribute('data-archive-pending')))).toEqual(['second']);
      await page.evaluate(row => window.postMessage({ channel: 'wabp.archive-pending', type: 'pending', bot: 'ready',
        rows: [{ ...row, requestId: 'first' }, { ...row, requestId: 'second', status: 'failed', reason: 'WhatsApp refused the message' }]
      }, '*'), row);
      await page.waitForSelector('[data-archive-pending-status="failed"]');
      expect(await page.$(pending)).toBeNull();
      expect(await page.$$eval('.archive-pending-actions button', nodes => nodes.map(node => node.textContent))).toEqual(['Dismiss']);
    });
  });

  it.each([
    ['asc', false], ['asc', true], ['desc', false], ['desc', true]
  ] as const)('opens at unread and jumps to latest in %s order (host restore: %s)', async (order, restore) => {
    const exporter = new ChatArchiveExportService({} as never, {} as never);
    const timestamp = (index: number) => new Date(Date.UTC(2026, 11, 18, 12, 0, index));
    const html = (await exporter.exportAuthorizedMessages({
      chatId: '123@lid', chatTitle: 'Opening unread', format: 'html', presentation: 'embedded', order, deferredMedia: true,
      messages: Array.from({ length: 10 }, (_, index) => message(`Message ${index}\n`.repeat(24), {
        searchDocumentId: `doc-${index}`, waMsgId: `msg-${index}`, timestamp: timestamp(index)
      }))
    })).buffer.toString().replace('<html ', `<html data-archive-follow-latest="true" data-archive-unread-position="true" data-archive-unread-marker="${timestamp(7).getTime()}" data-archive-unread-count="2" `);
    const latest = order === 'asc' ? Number.MAX_SAFE_INTEGER : 0;
    await withArchiveHtmlPage(html, async page => {
      await page.waitForFunction(() => {
        const divider = document.querySelector('.archive-live-divider')?.getBoundingClientRect();
        return divider && Math.abs(divider.top + divider.height / 2 - innerHeight / 2) <= 1;
      }, { timeout: 2000 });
      // The frame hides its own toolbar on host-ready, so compare the place on screen, not scrollY.
      const start = await page.$eval('.archive-live-divider', node => node.getBoundingClientRect().top);
      expect(await page.$eval('.archive-live-divider', node => node.textContent)).toBe('New messages (2)');
      const opening = await page.evaluate(({ latest, restore }) => new Promise<number>(resolve => {
        const channel = { channel: 'topomare.archive', version: 1 };
        window.postMessage({ ...channel, type: 'host-ready' }, '*');
        if (restore) window.postMessage({ ...channel, type: 'restore-scroll', scrollTop: latest }, '*');
        window.addEventListener('message', function receive(event) {
          if (event.data?.type !== (restore ? 'restore-scroll' : 'host-ready')) return;
          window.removeEventListener('message', receive);
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(
            document.querySelector('.archive-live-divider')!.getBoundingClientRect().top)));
        });
      }), { latest, restore });
      expect(Math.abs(opening - start)).toBeLessThanOrEqual(1);
      await page.evaluate(latest => window.postMessage({ channel: 'topomare.archive', version: 1,
        type: 'restore-scroll', scrollTop: latest }, '*'), latest);
      await page.waitForFunction(order => scrollY === (order === 'asc'
        ? document.documentElement.scrollHeight - document.documentElement.clientHeight : 0), { timeout: 2000 }, order);
    });
  });

  it.each(['asc', 'desc'] as const)('marks only incoming live entries as unread in %s order', async order => {
    const exporter = new ChatArchiveExportService({} as never, {} as never);
    const render = async (indexes: number[], own: number[] = []) => (await exporter.exportAuthorizedMessages({
      chatId: '123@lid', chatTitle: 'Live archive', format: 'html', presentation: 'embedded', order, deferredMedia: true,
      embeddedOwnMessageIds: new Set(own.map(index => `doc-${index}`)),
      messages: indexes.map(index => message(`Message ${index}\n`.repeat(24), {
        searchDocumentId: `doc-${index}`, waMsgId: `msg-${index}`,
        timestamp: new Date(Date.UTC(2026, 11, 18, 12, 0, index))
      }))
    })).buffer.toString();
    const initial = await render([0, 1, 2, 3, 4, 5]);
    const own = await render([6], [6]);
    const mixed = await render([7, 8, 9], [7, 9]);
    await withArchiveHtmlPage(initial, async page => {
      await page.evaluate(() => window.postMessage({ channel: 'topomare.archive', version: 1, type: 'host-ready' }, '*'));
      const append = (html: string, requestId: number) => page.evaluate(({ html, requestId }) => new Promise(resolve => {
        window.addEventListener('message', function receive(event) {
          if (event.data?.type !== 'live-appended' || event.data.requestId !== requestId) return;
          window.removeEventListener('message', receive);
          resolve({ count: event.data.count, unread: event.data.unread });
        });
        window.postMessage({ channel: 'topomare.archive', version: 1, type: 'append-live', html, requestId }, '*');
      }), { html, requestId });
      expect.soft(await append(own, 1)).toEqual({ count: 1, unread: false });
      expect.soft(await page.$('.archive-live-divider')).toBeNull();
      expect(await append(mixed, 2)).toEqual({ count: 3, unread: true });
      expect(await page.$eval('.archive-live-divider', node => [
        (node.previousElementSibling as HTMLElement)?.dataset.archiveMessageId,
        (node.nextElementSibling as HTMLElement)?.dataset.archiveMessageId
      ])).toEqual(order === 'asc' ? ['doc-7', 'doc-8'] : ['doc-8', 'doc-7']);
    });
  });

  it('replaces a crew bot\'s copy of a group message when the preferred copy arrives', async () => {
    const exporter = new ChatArchiveExportService({} as never, {} as never);
    const render = async (id: string, waMsgId: string, text = 'Sent once') => {
      const row = message(text, { searchDocumentId: id, waMsgId, timestamp: new Date(Date.UTC(2026, 11, 20, 1, 0, 0)) });
      return (await exporter.exportAuthorizedMessages({
        chatId: '1@g.us', chatTitle: 'Crew group', format: 'html', presentation: 'embedded', order: 'asc', deferredMedia: true,
        messages: [row], embeddedOwnMessageIds: new Set([id]), operatorDelivery: new Map(),
        operatorMessageContexts: new Map([[id, { providerMessageId: waMsgId, fromMe: true, senderName: 'Sender' }]])
      })).buffer.toString();
    };
    const initial = await render('first', 'true_1@g.us_ONE_7@lid', 'Earlier');
    const worker = await render('worker-copy', 'true_1@g.us_TWO_7@lid');
    const employer = await render('employer-copy', 'false_1@g.us_TWO_7@lid');
    const other = await render('other', 'false_1@g.us_THREE_7@lid');
    await withArchiveHtmlPage(initial, async page => {
      await page.evaluate(() => window.postMessage({ channel: 'topomare.archive', version: 1, type: 'host-ready' }, '*'));
      const append = async (html: string, requestId: number) => {
        await page.evaluate(({ html, requestId }) => new Promise<void>(resolve => {
          window.addEventListener('message', function receive(event) {
            if (event.data?.type !== 'live-appended' || event.data.requestId !== requestId) return;
            window.removeEventListener('message', receive);
            resolve();
          });
          window.postMessage({ channel: 'topomare.archive', version: 1, type: 'append-live', html, requestId }, '*');
        }), { html, requestId });
        return page.$$eval('[data-archive-message-kind="message"]', rows => rows.map(row => row.getAttribute('data-archive-message-id')));
      };
      expect(await append(worker, 1)).toEqual(['first', 'worker-copy']);
      expect(await append(employer, 2)).toEqual(['first', 'employer-copy']);
      expect(await append(worker, 3)).toEqual(['first', 'employer-copy']);
      expect(new Set(await append(other, 4))).toEqual(new Set(['first', 'employer-copy', 'other']));
    });
  });

  it('follows live Chats near the latest edge and after a composer send, while preserving history reading', async () => {
    const exporter = new ChatArchiveExportService({} as never, {} as never);
    const row = (index: number, fromMe = false) => message(`Message ${index}`, {
      searchDocumentId: `doc-${index}`, waMsgId: `msg-${index}`, fromMe,
      timestamp: new Date(Date.UTC(2026, 11, 18, 12, 0, index))
    });
    const render = async (messages: ChatArchiveSearchResult[], operator = true) => (await exporter.exportAuthorizedMessages({
      chatId: '123@lid', chatTitle: 'Live Chats', format: 'html', presentation: 'embedded', order: 'asc', deferredMedia: true,
      messages, ...(operator ? { operatorDelivery: new Map(), operatorMessageContexts: new Map(messages.map(message => [message.searchDocumentId, {
        providerMessageId: message.waMsgId, fromMe: message.fromMe, senderName: 'Sender'
      }])) } : {})
    })).buffer.toString();
    const recent = await render(Array.from({ length: 30 }, (_, index) => row(index)));
    const first = await render([row(30)]);
    const second = await render([row(31)]);
    const own = await render([row(32, true)]);
    const position = (page: Page) => page.evaluate(() => {
      const { scrollHeight, clientHeight } = document.documentElement;
      return { top: scrollY, bottomGap: scrollHeight - clientHeight - scrollY, scrollHeight };
    });
    const append = (page: Page, html: string, index: number) => page.evaluate(({ html, index }) => new Promise<boolean>(resolve => {
      const channel = { channel: 'topomare.archive', version: 1 };
      const receive = (event: MessageEvent) => {
        if (event.data?.type !== 'live-appended' || event.data.requestId !== index) return;
        window.removeEventListener('message', receive);
        resolve(event.data.unread);
      };
      window.addEventListener('message', receive);
      window.postMessage({ ...channel, type: 'host-ready' }, '*');
      window.postMessage({ ...channel, type: 'append-live', requestId: index, html, previousHeadId: `doc-${index - 1}` }, '*');
    }), { html, index });
    const atBottom = () => document.documentElement.scrollHeight - document.documentElement.clientHeight === scrollY;
    await withArchiveHtmlPage(recent.replace('<html ', '<html data-archive-follow-latest="true" '), async page => {
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight - document.documentElement.clientHeight - 12));
      expect((await position(page)).bottomGap).toBe(12);
      expect(await append(page, first, 30)).toBe(false);
      expect((await position(page)).bottomGap).toBe(0);

      await page.setViewport({ width: 800, height: 420 });
      await page.waitForFunction(atBottom, { timeout: 2000 });
      expect((await position(page)).bottomGap).toBe(0);

      await page.evaluate(() => window.scrollTo(0, 100));
      expect(await append(page, second, 31)).toBe(true);
      expect((await position(page)).top).toBe(100);

      await page.evaluate(() => window.postMessage({ channel: 'topomare.archive', version: 1, type: 'composer-queued' }, '*'));
      await page.waitForFunction(atBottom, { timeout: 2000 });
      expect(await append(page, own, 32)).toBe(false);
      const pending = await position(page);
      expect(pending.bottomGap).toBe(0);
      expect(await page.$eval('[data-archive-delivery="doc-32"]', node => getComputedStyle(node).display)).toBe('none');
      await page.evaluate(() => {
        const request = { channel: 'wabp.archive-delivery', requestId: 1 };
        window.postMessage({ ...request, type: 'request' }, '*');
        window.postMessage({ ...request, type: 'patch', delivery: { 'doc-32': 'sent' } }, '*');
      });
      await page.waitForFunction(previousHeight => document.documentElement.scrollHeight > previousHeight
        && document.documentElement.scrollHeight - document.documentElement.clientHeight === scrollY, { timeout: 2000 }, pending.scrollHeight);
    });
    await withArchiveHtmlPage(await render(Array.from({ length: 30 }, (_, index) => row(index)), false), async page => {
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      expect(await append(page, first, 30)).toBe(true);
      expect((await position(page)).bottomGap).toBeGreaterThan(0);
    });
  });

  it('attaches operator context only when the owner renderer explicitly supplies it',async()=>{
    const service=new ChatArchiveExportService({} as never,{} as never);const row=message('Owner context',{searchDocumentId:'doc-owner'});
    const base={chatId:'group@g.us',chatTitle:'Menu',format:'html' as const,presentation:'embedded' as const,deferredMedia:true,messages:[row]};
    const publicHtml=(await service.exportAuthorizedMessages(base)).buffer.toString();expect(publicHtml).not.toContain('data-archive-menu-context=');
    const html=(await service.exportAuthorizedMessages({...base,operatorMessageContexts:new Map([['doc-owner',{providerMessageId:'private-provider-id',sender:'private-person@lid',senderName:'Ana',fromMe:false}]])})).buffer.toString();
    await withArchiveHtmlPage(html,async page=>{expect(await page.$eval('[data-archive-menu-context]',node=>JSON.parse(node.getAttribute('data-archive-menu-context')!))).toMatchObject({providerMessageId:'private-provider-id',senderName:'Ana'});});
  });

  it('keeps delivery ticks and their frame script exclusive to the operator transcript', async () => {
    const pdf = vi.fn(async (html: string) => Buffer.from(html));
    const service = new ChatArchiveExportService({} as never, {} as never, pdf);
    const own = message('Own', { searchDocumentId: 'own', fromMe: true });
    const pending = message('Pending', { searchDocumentId: 'pending', fromMe: true });
    const echoed = message('Echoed', { searchDocumentId: 'echoed', fromMe: true });
    const inbound = message('Inbound', { searchDocumentId: 'inbound' });
    const base = { chatId: 'group@g.us', chatTitle: 'Delivery', format: 'html' as const,
      locale: 'pt-PT' as const, generatedAt: new Date('2026-12-18T12:00:00Z'), messages: [own, pending, echoed, inbound] };
    const member = { ...base, presentation: 'embedded' as const, deferredMedia: true };
    const ticks = new Map([['own', 'read'], ['inbound', 'read']] as const);
    const context = new Map([
      ['own', { providerMessageId: own.waMsgId, fromMe: true, senderName: 'Own' }],
      ['pending', { providerMessageId: pending.waMsgId, fromMe: true, senderName: 'Own' }],
      ['echoed', { providerMessageId: echoed.waMsgId, fromMe: true, senderName: 'Own', requestId: 'send-request' }],
      ['inbound', { providerMessageId: inbound.waMsgId, fromMe: false, senderName: 'Inbound' }]
    ]);
    const html = (await service.exportAuthorizedMessages({
      ...member, embeddedOwnMessageIds: new Set(['own', 'pending', 'echoed']), operatorMessageContexts: context, operatorDelivery: ticks
    })).buffer.toString();
    expect(html).toContain('data-archive-delivery="own" data-status="read" role="img" aria-label="Lida"');
    expect(html).toContain('data-archive-delivery="pending" role="img" hidden');
    expect(html).toContain('data-archive-delivery="echoed" data-status="sent" role="img" aria-label="Enviada"');
    expect(html).not.toContain('data-archive-delivery="inbound"');
    expect(html).toContain('wabp.archive-delivery');
    await expect(service.exportAuthorizedMessages({ ...member, operatorDelivery: ticks }))
      .resolves.toMatchObject({ buffer: (await service.exportAuthorizedMessages(member)).buffer });
    await expect(service.exportAuthorizedMessages({ ...base, operatorDelivery: ticks, operatorMessageContexts: context }))
      .resolves.toMatchObject({ buffer: (await service.exportAuthorizedMessages(base)).buffer });
    const pdfInput = { ...base, format: 'pdf' as const };
    await expect(service.exportAuthorizedMessages({ ...pdfInput, operatorDelivery: ticks, operatorMessageContexts: context }))
      .resolves.toMatchObject({ buffer: (await service.exportAuthorizedMessages(pdfInput)).buffer });
  });

  it('keeps forwards and link previews in member exports and limits marks and poll choices to Chats', async () => {
    const pdf = vi.fn(async (html: string) => Buffer.from(html));
    const service = new ChatArchiveExportService({} as never, {} as never, pdf);
    const link = message('https://example.test/a', { searchDocumentId: 'link',
      reactions: [{ sourceMessageId: 'own-reaction', reactorWid: 'alice@c.us', emoji: '👍', removed: false,
        timestamp: new Date('2026-11-06T18:42:00Z') }],
      archiveContent: { forwarded: true, forwardingScore: 4, linkPreview: {
        url: 'https://example.test/a?x=1&y=2', title: '<Headline>', description: 'A short description', thumbnailJpeg: '/9j/2Q=='
      } } });
    const text = message('other text', { archiveContent: { forwarded: true, forwardingScore: 3,
      linkPreview: { url: 'http://example.test/text', title: 'No picture', description: '' } } });
    const poll = message('Pick one', { searchDocumentId: 'poll', messageType: 'poll_creation', objectView: {
      kind: 'poll', question: 'Pick one', selectableOptionsCount: 1, totalVoters: 1,
      allowAddOption: false, hideParticipantName: true,
      options: [{ id: 'key-1', name: 'A & B', ordinal: 1, voteCount: 1, voters: [] }]
    } });
    const removed = message('Message deleted', { searchDocumentId: 'removed', messageType: 'message_deleted' });
    const base = { chatId: 'group@g.us', chatTitle: 'Chat', format: 'html' as const, messages: [link, text, poll, removed] };
    const operatorRowState = new Map([
      ['removed', { documentId: 'removed', marks: { starred: false, pinExpiresAt: null } }],
      ['link', { documentId: 'link', ownReaction: '👍', marks: { starred: true, pinExpiresAt: '2027-01-01T00:00:00.000Z' } }],
      ['poll', { documentId: 'poll', marks: { starred: false, pinExpiresAt: null },
        poll: { maximum: 1, closed: true, options: new Map([['key-1', { name: 'A & B', selected: true }]]) } }]
    ]);
    const embedded = { ...base, presentation: 'embedded' as const, deferredMedia: true };
    const operator = (await service.exportAuthorizedMessages({ ...embedded, operatorRowState, operatorDelivery: new Map(),
      operatorMessageContexts: new Map(base.messages.map(row => [row.searchDocumentId, {
        providerMessageId: row.waMsgId, fromMe: false, senderName: 'Alice'
      }])) })).buffer.toString();
    expect(operator).toContain('data-archive-own-reaction="true"');
    expect(operator).toMatch(/data-archive-message-id="removed"[^>]+data-archive-deleted=""/u);
    expect(operator).toContain('data-archive-star><svg');
    expect(operator).toContain('data-archive-pin="2027-01-01T00:00:00.000Z"');
    expect(operator).toContain('data-archive-poll-max="1" data-archive-poll-multiple="false" data-archive-poll-closed="true"');
    expect(operator).toContain('data-archive-poll-option-key="key-1" data-archive-poll-option-name="A &amp; B" data-archive-poll-selected="true"');

    for (const input of [embedded, base, { ...base, format: 'pdf' as const }]) {
      const html = (await service.exportAuthorizedMessages({ ...input, operatorRowState })).buffer.toString();
      expect(html).toContain('Forwarded many times</div>');
      expect(html).toContain('Forwarded</div>');
      expect(html).toContain('href="https://example.test/a?x=1&amp;y=2" target="_blank" rel="noreferrer"');
      expect(html).toContain('&lt;Headline&gt;');
      expect(html).toContain('src="data:image/jpeg;base64,/9j/2Q=="');
      expect(html).toContain('rel="noreferrer"><span><strong>No picture</strong>');
      const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gu, '');
      expect(markup).not.toMatch(/data-archive-(marks|star|pin|poll|menu-context|own-reaction|deleted)/u);
      expect(markup).not.toMatch(/business-labels|search-this-chat|crew-message-results|report-to-admins/u);
      expect(html).not.toContain('wabp.archive-delivery');
    }
    const portuguese = (await service.exportAuthorizedMessages({ ...base, locale: 'pt-PT' })).buffer.toString();
    expect(portuguese).toContain('Reencaminhada muitas vezes');
  });

  it('authorizes all three inline scripts after adding the composer bridge to an operator transcript', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const row = message('Own', { searchDocumentId: 'own', fromMe: true });
    const transcript = await service.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Operator transcript', format: 'html', presentation: 'embedded', deferredMedia: true,
      messages: [row],
      operatorDelivery: new Map([['own', 'sent']]),
      operatorMessageContexts: new Map([['own', { providerMessageId: row.waMsgId, fromMe: true, senderName: 'Own' }]])
    });
    const html = enableComposerFileBridge(transcript.buffer.toString('utf8'));
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/u.exec(html)?.[1];
    const scriptSources = csp?.split(';').map(directive => directive.trim().split(/\s+/u))
      .find(([name]) => name === 'script-src');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)];
    expect(scripts).toHaveLength(3);
    for (const [, script] of scripts) {
      const hash = createHash('sha256').update(script!).digest('base64');
      expect(scriptSources).toContain(`'sha256-${hash}'`);
    }
  });

  it('uses embedded ownership and distinct speaker identities without changing downloaded direction', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const row = (id: string, fromMe: boolean) => message(id, {
      waMsgId: id, searchDocumentId: id, fromMe,
      authorIdentity: { identityId: id + '-identity', displayName: 'Same display name', wids: [], lids: [], aliases: [] },
    });
    const input = {
      chatId: 'group@g.us', chatTitle: 'Ownership', format: 'html' as const, deferredMedia: true,
      messages: [row('crew-bot', false), row('same-name', false), row('viewer', true)],
      embeddedOwnMessageIds: new Set(['crew-bot']),
    };
    const html = (await service.exportAuthorizedMessages({ ...input, presentation: 'embedded' })).buffer.toString();
    const rowHtml = (id: string) => html.split(`data-archive-message-id="${id}"`)[1]?.split('class="archive-timeline-entry"')[0] ?? '';
    expect(rowHtml('crew-bot')).toContain('class="message-row outgoing"');
    expect(rowHtml('viewer')).toContain('class="message-row incoming"');
    expect(rowHtml('crew-bot').match(/data-archive-speaker="[^"]+"/)?.[0])
      .not.toBe(rowHtml('same-name').match(/data-archive-speaker="[^"]+"/)?.[0]);
    expect(html).not.toContain('crew-bot-identity');

    const download = (await service.exportAuthorizedMessages(input)).buffer.toString();
    expect(download.match(/class="message-row outgoing"/g)).toHaveLength(1);
    expect(download).toMatch(/class="message-row outgoing"[\s\S]*?>viewer</u);
  });

  it('shares a speaker token across embedded messages from an unresolved sender', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const messages = ['first', 'second'].map(text => message(text, { authorWid: undefined, authorIdentity: undefined }));
    const { buffer } = await service.exportAuthorizedMessages({
      chatId: 'group@g.us', chatTitle: 'Unresolved sender', format: 'html', presentation: 'embedded', deferredMedia: true, messages,
    });
    const tokens = [...buffer.toString().matchAll(/data-archive-speaker="([a-f0-9]{12})"/gu)].map(match => match[1]);
    const expected = createHash('sha256').update('Unknown participant').digest('hex').slice(0, 12);
    expect(tokens).toEqual([expected, expected]);
  });

  it('exports message IDs and progressive context controls for text-only messages',async()=>{
    const service=new ChatArchiveExportService({} as never,{} as never);
    const html=(await service.exportAuthorizedMessages({chatId:'group@g.us',chatTitle:'Menu',format:'html',presentation:'embedded',deferredMedia:true,messages:[message('Text-only',{searchDocumentId:'doc-menu',reactions:[{sourceMessageId:'reaction-activity',reactorWid:'bob@c.us',emoji:'👍',removed:false,timestamp:new Date('2026-11-06T18:42:00Z')}]})]})).buffer.toString();
    expect(html).toContain('data-archive-message-id="doc-menu"');
    expect(html).toContain(`data-archive-reaction-target="doc-menu"`);
    expect(html).toContain(`data-archive-reaction-key="${chatArchiveReactionLineKey(chatArchiveReactionPersonToken('bob@c.us'), 'doc-menu')}"`);
    expect(html).not.toContain('bob@c.us');
    await withArchiveHtmlPage(html,async page=>{
      await page.waitForSelector('.message-menu-button');
      const reaction = '[data-archive-reaction-target="doc-menu"] details';
      expect(await page.$eval(reaction, node => (node as HTMLDetailsElement).open)).toBe(false);
      await page.click(reaction + ' summary');
      expect(await page.$eval(reaction + ' .quote-link', node => node.getAttribute('data-archive-message-id'))).toBe('msg-Text-only');
      expect(await page.$$eval('.message-menu-button',nodes=>nodes.length)).toBe(1);
      expect(await page.$eval('.message-menu-button',node=>node.getAttribute('aria-label'))).toBe('Message actions');
      expect(await page.$eval('.message-menu-button',node=>node.closest('[data-archive-copy-text]')?.getAttribute('data-archive-copy-text'))).toBe('Text-only');
    });
  });

  it.each(['html', 'pdf'] as const)('uses the workspace palette in rendered %s messages', async format => {
    const service = new ChatArchiveExportService({} as never, {} as never, async html => Buffer.from(html));
    const html = (await service.exportAuthorizedMessages({ chatId: 'group', chatTitle: 'Palette', format,
      messages: [message('Incoming https://example.test'), message('Outgoing', { fromMe: true })] })).buffer.toString();
    await withArchiveHtmlPage(html, async page => {
      const colors = await page.evaluate(() => ({
        background: getComputedStyle(document.querySelector('main')!).backgroundColor,
        page: getComputedStyle(document.body).backgroundColor,
        incoming: getComputedStyle(document.querySelector('.message-row:not(.outgoing) .message')!).backgroundColor,
        outgoing: getComputedStyle(document.querySelector('.outgoing .message')!).backgroundColor,
        link: getComputedStyle(document.querySelector('.message a')!).color,
        day: getComputedStyle(document.querySelector('.day')!).backgroundColor,
      }));
      expect(colors.page).toBe(format === 'html' ? 'rgb(13, 21, 18)' : 'rgb(16, 27, 23)');
      expect(colors.incoming).toBe('rgb(22, 35, 30)');
      expect(colors.outgoing).toBe('rgb(37, 67, 54)');
      expect(colors.link).toBe('rgb(135, 215, 180)');
      expect(colors.day).toBe('rgb(28, 46, 37)');
    });
  });

  it.each(['html', 'pdf'] as const)('renders a bounded %s snippet with its query, match and omission markers', async format => {
    const before = message('Earlier context');
    const hit = message('The special needle');
    const after = message('Later context');
    const archive = {
      searchSnippetSelection: vi.fn(async () => ({ matchCount: 1, totalMessageCount: 100,
        searchDocumentIds: [before.searchDocumentId, hit.searchDocumentId, after.searchDocumentId],
        matchDocumentId: hit.searchDocumentId, omittedBefore: true, omittedAfter: true, coversFullConversation: false })),
      getMessageDetails: vi.fn(async () => [after, hit, before]),
      listChats: vi.fn(async () => [{ chatDisplayName: 'Launch' }]),
      avatarDataUrlsForMessages: vi.fn(async () => new Map())
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never, async html => Buffer.from(html));
    const document = await service.exportSearchSnippet({ actorWid: 'member', chatId: 'group@g.us',
      query: 'special <needle>', snapshotAt: new Date('2026-10-16T10:00:00Z'), format });
    expect(document.filename).toBe(`launch-archive-snippet.${format}`);
    expect(document.coverage).toMatchObject({ completeness: 'partial', totalMessageCount: 100, includedMessageCount: 3, omittedMessageCount: 97 });
    const html = document.buffer.toString();
    expect(html).toContain('Search snippet');
    expect(html).toContain('special &lt;needle&gt;');
    expect(html).toContain('Earlier messages omitted');
    expect(html).toContain('Later messages omitted');
    expect(html).toContain('<strong class="search-match">Search match</strong>');
    expect(html).not.toContain('Omitted range: None');
    expect(archive.avatarDataUrlsForMessages).toHaveBeenCalledOnce();
    access.canReadChat.mockResolvedValue(false);
    archive.searchSnippetSelection.mockClear();
    await expect(service.exportSearchSnippet({ actorWid: 'member', chatId: 'group@g.us', query: 'needle', snapshotAt: new Date(), format })).rejects.toThrow('access');
    expect(archive.searchSnippetSelection).not.toHaveBeenCalled();
  });

  it('refuses snippets when the visible result changed to multiple matches', async () => {
    const service = new ChatArchiveExportService({ searchSnippetSelection: vi.fn(async () => ({ matchCount: 2 })) } as never,
      { canReadChat: vi.fn(async () => true) } as never);
    await expect(service.exportSearchSnippet({ actorWid: 'member', chatId: 'group', query: 'needle', snapshotAt: new Date(), format: 'html' }))
      .rejects.toThrow('exactly one');
  });

  it('uses the search snapshot for the full conversation as well as the snippet', async () => {
    const snapshotAt = new Date('2026-10-16T10:00:00Z');
    const archive = { listChats: vi.fn(async () => []), listMessages: vi.fn(async () => [message('one')]) };
    const service = new ChatArchiveExportService(archive as never, { canReadChat: vi.fn(async () => true) } as never);
    await service.exportChat({ actorWid: 'member', chatId: 'group', format: 'html', snapshotAt, fullTranscript: true });
    expect(archive.listMessages).toHaveBeenCalledWith(expect.objectContaining({ snapshotAt }));
  });

  it.each(['html', 'pdf'] as const)('renders WhatsApp text formatting in %s messages without adding blank lines', async format => {
    const service = new ChatArchiveExportService({} as never, {} as never, async html => Buffer.from(html));
    const text = '*Saturday* _early_ ~late~ `08:00` ```npm *x*```\n> *quoted*\n- one\n- two\n1. first\nsee https://example.test/a_b?x=1&y=2.';
    const html = (await service.exportAuthorizedMessages({ chatId: 'group', chatTitle: 'Formatting', format, messages: [message(text)] })).buffer.toString();
    expect(html).toContain('<strong>Saturday</strong> <em>early</em> <s>late</s> <code class="wa-code">08:00</code> <code class="wa-mono">npm *x*</code>');
    expect(html).toContain('href="https://example.test/a_b?x=1&amp;y=2"');
    await withArchiveHtmlPage(html, async page => {
      const layout = await page.evaluate(() => {
        const items = [...document.querySelectorAll('.message .wa-quote, .message .wa-list-item')] as HTMLElement[];
        const tops = items.map((item) => item.getBoundingClientRect().top);
        const line = parseFloat(getComputedStyle(items[0]!).lineHeight) || 20;
        return { count: items.length, steps: tops.slice(1).map((top, index) => top - tops[index]!), line,
          markers: [...document.querySelectorAll('.message .wa-list-marker')].map((node) => node.textContent),
          link: (document.querySelector('.message a') as HTMLAnchorElement).href };
      });
      expect(layout.count).toBe(4);
      expect(layout.markers).toEqual(['•', '•', '1.']);
      for (const step of layout.steps) expect(step).toBeLessThan(layout.line * 1.6);
      expect(layout.link).toBe('https://example.test/a_b?x=1&y=2');
    });
  });

  it('keeps PDF text readable at phone width and constrains tall media without preformatted markup gaps', async () => {
    const attachment = retainedMedia('picture', 'photo.png', 'image/png', 1);
    // PDF previews are decoded and re-encoded with bounded pixels, so the attachment must be a real image.
    const tall = await sharp({ create: { width: 40, height: 400, channels: 3, background: { r: 22, g: 35, b: 30 } } }).png().toBuffer();
    const service = new ChatArchiveExportService({ getMediaDownload: vi.fn(async () => ({ media: attachment, buffer: tall })) } as never,
      {} as never, async html => Buffer.from(html));
    const html = (await service.exportAuthorizedMessages({ chatId: 'group', chatTitle: 'Phone preview', format: 'pdf',
      messages: [message('Readable text\nSecond line', { hasMedia: true, media: [attachment] })] })).buffer.toString();
    await withArchiveHtmlPage(html, async page => {
      await page.setViewport({ width: 408, height: 726 });
      await page.emulateMediaType('print');
      const sizes = await page.evaluate(() => {
        const body = document.querySelector('.body')!;
        const text = document.querySelector('.message-text')!;
        const img = document.querySelector('.media-preview img')!;
        return { font: parseFloat(getComputedStyle(body).fontSize), bodySpace: getComputedStyle(body).whiteSpace,
          textSpace: getComputedStyle(text).whiteSpace, maxImageHeight: parseFloat(getComputedStyle(img).maxHeight),
          pageWidth: document.documentElement.scrollWidth };
      });
      expect(sizes.font).toBeGreaterThanOrEqual(18);
      expect(sizes.bodySpace).toBe('normal');
      expect(sizes.textSpace).toBe('pre-wrap');
      expect(sizes.maxImageHeight).toBeLessThanOrEqual(152);
      expect(sizes.pageWidth).toBe(408);
    });
  });

  it.each(['html', 'pdf'] as const)('renders localized readable dates and retained avatars in %s', async format => {
    const stamp = new Date('2026-10-16T09:14:29.474Z');
    const avatar = 'data:image/png;base64,aGVsbG8=';
    const service = new ChatArchiveExportService({} as never, {} as never, async html => Buffer.from(html));
    const input = { chatId: 'group', chatTitle: 'Trip', format, generatedAt: stamp,
      messages: [message('Hello', { timestamp: stamp, authorIdentity: {
        identityId: 'alex', displayName: 'Alex', wids: [], lids: [], aliases: [] } })],
      avatarDataUrls: new Map([['alex', avatar]]) };
    const html = (await service.exportAuthorizedMessages(input)).buffer.toString();
    expect(html).toContain('16 Oct 2026, 09:14 UTC');
    expect(html).toContain('datetime="2026-10-16T09:14:29.474Z"');
    expect(html).not.toContain('>2026-10-16T');
    expect(html).toContain('Alex profile picture');
    expect(html).toContain(avatar);
    const portuguese = (await service.exportAuthorizedMessages({ ...input, locale: 'pt-PT' })).buffer.toString();
    expect(portuguese).toContain('16/10/2026, 09:14 UTC');
  });

  it('includes a group link on ordinary and size-limited exports after authorization', async () => {
    const resolveUrl = vi.fn(async () => 'https://archive.example.test/?chatId=internal&workspace=scope%3Ascope');
    const archive = { listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Group' }]),
      listMessages: vi.fn(async () => [message('one')]) };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never, undefined, resolveUrl);
    const request = { actorWid: 'member@c.us', chatId: 'group@g.us', format: 'txt' as const };
    expect((await service.exportChat(request)).archiveUrl).toContain('chatId=internal');
    expect((await service.exportChatSet({ ...request, maxBytes: 100_000, overflowStrategy: 'truncate_oldest' })).documents[0]?.archiveUrl).toContain('chatId=internal');
    expect(resolveUrl).toHaveBeenCalledWith('group@g.us', undefined);
    resolveUrl.mockClear(); access.canReadChat.mockResolvedValue(false);
    await expect(service.exportChat(request)).rejects.toThrow();
    expect(resolveUrl).not.toHaveBeenCalled();
  });

  it('accepts exactly 100 MiB and rejects one byte more without allocating export fixtures', () => {
    const summary: ChatArchiveExportSummary = {
      filename: 'launch-group-archive.html',
      mimeType: 'text/html; charset=utf-8',
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      messageCount: 42,
      chatTitle: 'Launch Group',
      format: 'html'
    };

    expect(() => assertChatArchiveExportSize(summary, OUTBOUND_DOCUMENT_MAX_BYTES)).not.toThrow();
    expect(() => assertChatArchiveExportSize({
      ...summary,
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1
    }, OUTBOUND_DOCUMENT_MAX_BYTES)).toThrow(ChatArchiveExportTooLargeError);
  });

  it('enforces the aggregate HTML document-set byte ceiling without allocating large buffers', () => {
    const summary: ChatArchiveExportSummary = {
      filename: 'launch-group-archive.html',
      mimeType: 'text/html; charset=utf-8',
      sizeBytes: MAX_CHAT_ARCHIVE_HTML_SET_BUFFER_BYTES,
      messageCount: 42,
      chatTitle: 'Launch Group',
      format: 'html'
    };

    expect(() => assertChatArchiveHtmlSetBufferSize(summary)).not.toThrow();
    expect(() => assertChatArchiveHtmlSetBufferSize({
      ...summary,
      sizeBytes: MAX_CHAT_ARCHIVE_HTML_SET_BUFFER_BYTES + 1
    })).toThrow(ChatArchiveExportTooLargeError);
  });

  it('reports rendered export metadata on typed oversized failures', async () => {
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('one'), message('two')])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never,
      vi.fn(async () => Buffer.from('12345'))
    );

    await expect(service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'pdf',
      maxBytes: 4
    })).rejects.toMatchObject({
      code: 'archive_export_too_large',
      filename: 'launch-group-archive.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 5,
      maxBytes: 4,
      messageCount: 2,
      chatTitle: 'Launch Group',
      format: 'pdf'
    });
  });

  it('rejects the default complete export before loading rows when the synchronous message limit is exceeded', async () => {
    const listMessages = vi.fn();
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({ messageCount: 20_001, bodyCharacterCount: 500_000 })),
      listMessages
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const exportPromise = service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    });
    await expect(exportPromise).rejects.toBeInstanceOf(ChatArchiveExportMessageLimitError);
    await expect(exportPromise).rejects.toMatchObject({
      code: 'archive_export_message_limit_exceeded',
      statusCode: 422,
      filename: 'launch-group-archive.html',
      totalMessageCount: 20_001,
      maxMessages: 20_000
    });
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('loads the complete retained transcript when explicitly requested without truncation', async () => {
    const listMessages = vi.fn(async () => [message('complete retained row')]);
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({ messageCount: 20_001, bodyCharacterCount: 500_000 })),
      listMessages
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    await expect(service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json',
      fullTranscript: true
    })).resolves.toMatchObject({
      filename: 'launch-group-archive.json',
      coverage: { completeness: 'complete' }
    });
    expect(listMessages).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      order: 'asc'
    }));
  });

  it('rejects conflicting full-transcript and bounded-message options', async () => {
    const service = new ChatArchiveExportService(
      {} as never,
      { canReadChat: vi.fn(async () => true) } as never
    );
    await expect(service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      fullTranscript: true,
      maxMessages: 100
    })).rejects.toThrow('cannot also set maxMessages');
  });

  it('keeps the newest bounded rows and records exact partial coverage when truncating oldest messages', async () => {
    const archived = ['zero', 'one', 'two', 'three'].map((bodyText, index) => message(bodyText, {
      searchDocumentId: `search-${index}`,
      waMessageId: `row-${index}`,
      waMsgId: `msg-${index}`,
      timestamp: messageAt(index)
    }));
    const listMessages = vi.fn(async (input: { order?: 'asc' | 'desc'; limit?: number }) => {
      const ordered = input.order === 'desc' ? [...archived].reverse() : archived;
      return input.limit === undefined ? ordered : ordered.slice(0, input.limit);
    });
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({ messageCount: 4, bodyCharacterCount: 15 })),
      listMessages
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json',
      maxMessages: 2,
      overflowStrategy: 'truncate_oldest'
    });

    expect(document).toMatchObject({
      filename: 'launch-group-archive-partial.json',
      messageCount: 2,
      coverage: {
        completeness: 'partial',
        totalMessageCount: 4,
        includedMessageCount: 2,
        omittedMessageCount: 2,
        includedRange: {
          firstMessageAt: messageAt(2),
          lastMessageAt: messageAt(3)
        },
        omittedRange: {
          firstMessageAt: messageAt(0),
          lastMessageAt: messageAt(1)
        },
        overflowStrategy: 'truncate_oldest'
      }
    });
    const exported = JSON.parse(document.buffer.toString('utf8')) as {
      coverage: Record<string, unknown>;
      messages: Array<{ id: string }>;
    };
    expect(exported.coverage).toMatchObject({
      completeness: 'partial',
      totalMessageCount: 4,
      includedMessageCount: 2,
      omittedMessageCount: 2,
      includedRange: {
        firstMessageAt: messageAt(2).toISOString(),
        lastMessageAt: messageAt(3).toISOString()
      },
      omittedRange: {
        firstMessageAt: messageAt(0).toISOString(),
        lastMessageAt: messageAt(1).toISOString()
      },
      overflowStrategy: 'truncate_oldest'
    });
    expect(exported.messages.map((entry) => entry.id)).toEqual(['msg-2', 'msg-3']);
    expect(listMessages).toHaveBeenNthCalledWith(1, expect.objectContaining({
      excludeHidden: true,
      includeTimelineEventTargets: false,
      limit: 3,
      order: 'desc'
    }));
    expect(listMessages).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 1, order: 'asc' }));
  });

  it.each(['html', 'txt', 'json', 'pdf'] as const)(
    'labels newest-message truncation and coverage inside %s documents',
    async (format) => {
      const archived = ['zero', 'one', 'two', 'three'].map((bodyText, index) => message(bodyText, {
        searchDocumentId: `search-${index}`,
        waMessageId: `row-${index}`,
        waMsgId: `msg-${index}`,
        timestamp: messageAt(index)
      }));
      const archive = {
        listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
        measureMessages: vi.fn(async () => ({ messageCount: 4, bodyCharacterCount: 15 })),
        listMessages: vi.fn(async (input: { order?: 'asc' | 'desc'; limit?: number }) => {
          const ordered = input.order === 'desc' ? [...archived].reverse() : archived;
          return input.limit === undefined ? ordered : ordered.slice(0, input.limit);
        })
      };
      const service = new ChatArchiveExportService(
        archive as never,
        { canReadChat: vi.fn(async () => true) } as never,
        async (html) => Buffer.from(html)
      );

      const document = await service.exportChat({
        actorWid: 'member@c.us',
        chatId: 'group@g.us',
        format,
        maxMessages: 2,
        overflowStrategy: 'truncate_newest'
      });

      expect(document.filename).toBe(`launch-group-archive-partial.${format}`);
      expect(document.coverage).toMatchObject({
        completeness: 'partial',
        totalMessageCount: 4,
        includedMessageCount: 2,
        omittedMessageCount: 2,
        includedRange: {
          firstMessageAt: messageAt(0),
          lastMessageAt: messageAt(1)
        },
        omittedRange: {
          firstMessageAt: messageAt(2),
          lastMessageAt: messageAt(3)
        },
        overflowStrategy: 'truncate_newest'
      });
      const rendered = document.buffer.toString('utf8');
      if (format === 'json') {
        const exported = JSON.parse(rendered) as { coverage: Record<string, unknown> };
        expect(exported.coverage).toMatchObject({
          completeness: 'partial',
          includedMessageCount: 2,
          omittedMessageCount: 2,
          overflowStrategy: 'truncate_newest'
        });
      } else {
        expect(rendered).toContain('Partial archive');
        expect(rendered).toContain('Included messages: 2 of 4');
        expect(rendered).toContain('Omitted messages: 2');
        expect(rendered).toContain('1 Jun 2026, 10:00 UTC – 1 Jun 2026, 10:01 UTC');
        expect(rendered).toContain('1 Jun 2026, 10:02 UTC – 1 Jun 2026, 10:03 UTC');
        expect(rendered).toContain('Newest messages omitted; oldest messages included');
      }
    }
  );

  it.each(['html', 'txt', 'json', 'pdf'] as const)(
    'records complete coverage inside %s documents',
    async (format) => {
      const archive = {
        listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
        listMessages: vi.fn(async () => [message('one'), message('two')])
      };
      const service = new ChatArchiveExportService(
        archive as never,
        { canReadChat: vi.fn(async () => true) } as never,
        async (html) => Buffer.from(html)
      );

      const document = await service.exportChat({
        actorWid: 'member@c.us',
        chatId: 'group@g.us',
        format
      });

      expect(document.coverage).toMatchObject({
        completeness: 'complete',
        totalMessageCount: 2,
        includedMessageCount: 2,
        omittedMessageCount: 0,
        omittedRange: null,
        overflowStrategy: null
      });
      const rendered = document.buffer.toString('utf8');
      if (format === 'json') {
        expect(JSON.parse(rendered)).toMatchObject({
          coverage: {
            completeness: 'complete',
            totalMessageCount: 2,
            includedMessageCount: 2,
            omittedMessageCount: 0
          }
        });
      } else if (format === 'pdf') {
        expect(rendered).toContain('Complete conversation · 2 messages');
        expect(rendered).not.toContain('Omitted range: None');
      } else {
        expect(rendered).toContain('Completeness: Complete');
        expect(rendered).toContain('Included messages: 2 of 2');
        expect(rendered).toContain('Omitted messages: 0');
        expect(rendered).toContain('Omitted range: None');
      }
    }
  );

  it('reports the oldest sendable primary message regardless of older system and placeholder rows', async () => {
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [
        message('pin', { messageType: 'pin_in_chat_message', timestamp: messageAt(0) }),
        message('[unknown]', { messageType: 'unknown', archiveDisposition: 'unsupported_diagnostic', timestamp: messageAt(1) }),
        message('older chat', { timestamp: messageAt(2) }),
        message('newer chat', { timestamp: messageAt(3) })
      ])
    };
    const service = new ChatArchiveExportService(archive as never, { canReadChat: vi.fn(async () => true) } as never);
    const set = await service.exportChatSet({ actorWid: 'member@c.us', chatId: 'group@g.us', format: 'txt' });
    expect(set.coverage?.includedRange?.firstMessageAt).toEqual(messageAt(0));
    expect(set.documents[0]?.oldestSendableMessageAt).toEqual(messageAt(2));
  });

  it('exports a rich HTML archive as one self-contained internally paginated document', async () => {
    const archived = Array.from({ length: 5 }, (_, index) => message(`page-message-${index}`, {
      searchDocumentId: `search-page-${index}`,
      waMessageId: `row-page-${index}`,
      waMsgId: `msg-page-${index}`,
      timestamp: messageAt(index)
    }));
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxTimelineEntriesPerPart: 2
    });

    expect(set).toMatchObject({
      format: 'html',
      messageCount: 5,
      messageTypeCounts: { chat: 5 },
      placeholderMessageTypeCounts: {},
      chatTitle: 'Launch Group',
      coverage: {
        completeness: 'complete',
        totalMessageCount: 5,
        includedMessageCount: 5
      }
    });
    expect(set.documents).toHaveLength(1);
    expect(set.documents[0]).toMatchObject({
      filename: 'launch-group-archive.html',
      messageCount: 5
    });
    expect(set.documents[0]).not.toHaveProperty('part');

    const rendered = set.documents[0]!.buffer.toString('utf8');
    expect(rendered).toContain('Media (0)');
    for (const row of archived) {
      expect(occurrences(rendered, row.bodyText)).toBe(1);
    }
    expect(rendered).not.toContain('Part 1 of');
  });

  it('keeps the legacy filename for a one-document HTML set without multipart metadata', async () => {
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('one')])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    });

    expect(set.documents).toHaveLength(1);
    expect(set.documents[0]).toMatchObject({
      filename: 'launch-group-archive.html',
      messageCount: 1
    });
    expect(set.documents[0]).not.toHaveProperty('part');
    const html = set.documents[0]!.buffer.toString('utf8');
    expect(html).not.toContain('Part 1 of 1');
  });

  it('paginates a rich HTML document after 50 timeline entries without duplicating or dropping messages', async () => {
    const archived = Array.from({ length: 101 }, (_, index) => message(`ui-page-entry-${String(index).padStart(3, '0')}`, {
      searchDocumentId: `search-ui-page-${index}`,
      waMessageId: `row-ui-page-${index}`,
      waMsgId: `msg-ui-page-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index))
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    expect(html).toContain('aria-label="Message page navigation"');
    expect(html).toContain('aria-label="Message page 1 of 3"');
    expect(html).toContain('aria-label="Message page 2 of 3"');
    expect(html).toContain('aria-label="Message page 3 of 3"');
    expect(html).toContain('Page 1 of 3');
    expect(html).toContain('Page 2 of 3');
    expect(html).toContain('Page 3 of 3');
    expect(html).toContain('id="archive-view-message-page-1"');
    expect(html).toContain('id="archive-view-message-newest-page-2" aria-hidden="true"');
    expect(html).toContain('href="#archive-view-message-newest-page-2" aria-label="Next message page"');
    expect(html).toContain('href="#archive-view-message-newest-page-3" aria-label="Next message page"');
    expect(html).toContain('href="#archive-view-message-newest-all">Show all</a>');
    expect(html).toContain('Previous message page');
    expect(html).toContain('Next message page');
    expect(html).toContain('data-archive-page-jump');
    expect(html).toContain('aria-label="Page to open"');
    expect(html).toContain('aria-label="Last message page">Last</a>');
    expect(html).toContain('@media print');
    expect(html).toContain('#messages-panel, .archive-message-page, .archive-message-page[hidden] { display: block !important; }');
    expect(html).toContain('.message-pagination, .message-pagination-all { display: none !important; }');
    expect(html).toContain('.archive-media-view #media-panel { display: block !important; }');
    expect(html).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(html).toMatch(/script-src 'sha256-[A-Za-z0-9+/]+=*'/);
    expect(html).toContain("script-src-attr 'none'");
    expect(occurrences(html, '<script>')).toBe(1);
    for (const row of archived) {
      expect(occurrences(html, row.bodyText)).toBe(1);
    }
    expect(html.indexOf('ui-page-entry-051')).toBeLessThan(html.indexOf('aria-label="Message page 2 of 3"'));
    expect(html.indexOf('aria-label="Message page 2 of 3"')).toBeLessThan(html.indexOf('ui-page-entry-050'));
    expect(html.indexOf('ui-page-entry-001')).toBeLessThan(html.indexOf('aria-label="Message page 3 of 3"'));
    expect(html.indexOf('aria-label="Message page 3 of 3"')).toBeLessThan(html.indexOf('ui-page-entry-000'));
  });

  it('paginates rich HTML in the selected age order from page one with one CSP-hashed enhancement', async () => {
    const archived = Array.from({ length: 101 }, (_, index) => message(`age-sort-entry-${String(index).padStart(3, '0')}`, {
      searchDocumentId: `search-age-sort-${index}`,
      waMessageId: `row-age-sort-${index}`,
      waMsgId: `msg-age-sort-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index))
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    assertStaticHtmlStartingPointControls(html);
    expect(html).toMatch(/script-src 'sha256-[A-Za-z0-9+/]+=*'/);
    expect(html).toContain("script-src-attr 'none'");
    expect(occurrences(html, '<script>')).toBe(1);
    for (const row of archived) {
      expect(occurrences(html, row.bodyText)).toBe(1);
    }

    const labels = (indices: number[]) => indices.map((index) =>
      `age-sort-entry-${String(index).padStart(3, '0')}`
    );
    await withArchiveHtmlPage(html, async (page) => {
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels(range(100, 51, -1)));
      expect(await currentArchivePageEdge(page)).toBe('top');
      await clickVisibleArchiveLink(page, 'next message page');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels(range(50, 1, -1)));
      expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Message page 2 of 3');
      expect(await currentArchivePageEdge(page)).toBe('top');
      await clickVisibleArchiveLink(page, 'next message page');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels([0]));
      expect(await currentArchivePageEdge(page)).toBe('top');
      await page.evaluate(() => window.history.back());
      await page.waitForFunction(() => window.location.hash === '#archive-view-message-newest-page-2');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels(range(50, 1, -1)));
      expect(await currentArchivePageEdge(page)).toBe('top');
      await page.evaluate(() => {
        const form = Array.from(document.querySelectorAll<HTMLFormElement>('[data-archive-page-jump]'))
          .find(candidate => candidate.getClientRects().length)!;
        const input = form.querySelector<HTMLInputElement>('input[type="number"]')!;
        input.value = '3';
        form.requestSubmit();
      });
      await page.waitForFunction(() => window.location.hash === '#archive-view-message-newest-page-3');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels([0]));
      await clickVisibleArchiveLink(page, 'previous message page');

      await page.click('[data-archive-media-link]');
      await page.waitForFunction(() => document.documentElement.dataset.archiveView === 'media');
      await page.click('[data-archive-messages-link]');
      await page.waitForFunction(() => document.documentElement.dataset.archiveView === 'messages');
      await page.evaluate(() => window.history.back());
      await page.waitForFunction(() => document.documentElement.dataset.archiveView === 'media');
      await page.click('[data-archive-messages-link]');
      await page.waitForFunction(() => document.documentElement.dataset.archiveView === 'messages');
      expect(await page.evaluate(() => ({
        messages: getComputedStyle(document.getElementById('messages-panel')!).display,
        media: getComputedStyle(document.getElementById('media-panel')!).display
      }))).toEqual({ messages: 'block', media: 'none' });

      await loadArchiveHtml(page, html);
      await selectArchiveStartingPoint(page, 'oldest');
      expect(await page.evaluate(() => window.location.hash)).toBe('#archive-view-message-oldest-page-1');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels(range(0, 49)));
      expect(await currentArchivePageEdge(page)).toBe('top');
      await clickVisibleArchiveLink(page, 'next message page');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels(range(50, 99)));
      expect(await currentArchivePageEdge(page)).toBe('top');
      await clickVisibleArchiveLink(page, 'next message page');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels([100]));
      expect(await currentArchivePageEdge(page)).toBe('top');

      await loadArchiveHtml(page, html);
      await clickVisibleArchiveLink(page, 'show all');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels(range(100, 0, -1)));
      expect(await currentArchivePanelEdge(page)).toBe('top');

      await loadArchiveHtml(page, html);
      await selectArchiveStartingPoint(page, 'oldest');
      await clickVisibleArchiveLink(page, 'next message page');
      await page.emulateMediaType('print');
      expect(await visibleArchiveMessageTexts(page, 'age-sort-entry-')).toEqual(labels(range(0, 100)));
    });
  }, 90_000);

  it('decodes retained Media thumbnails without duplicating embedded attachment bytes', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
    const retained = retainedMedia('thumbnail', 'photo.png', 'image/png', png.length);
    const missing = { ...retainedMedia('missing-thumbnail', 'missing.jpg', 'image/jpeg', 1), hasBinary: false };
    const exporter = new ChatArchiveExportService({ getMediaDownload: vi.fn(async () => ({ media: retained, chatId: 'chat', buffer: png })) } as never, {} as never);
    const html = (await exporter.exportAuthorizedMessages({ chatId: 'chat', chatTitle: 'Media previews', format: 'html', presentation: 'embedded',
      messages: [message('Image caption', { media: [retained, missing], hasMedia: true })] })).buffer.toString('utf8');
    expect(occurrences(html, 'data:image/png;base64,')).toBe(1);
    expect(html).not.toContain('<header>');
    expect(html).not.toContain('class="archive-order-controls"');
    await withArchiveHtmlPage(html, async page => {
      await clickVisibleArchiveLink(page, 'media (2)');
      await page.waitForFunction(() => {
        const image = document.querySelector<HTMLImageElement>('.archive-visual img');
        return image?.complete && image.naturalWidth > 0;
      });
      expect(await page.$eval('.media-grid-unavailable', element => element.textContent)).toBe('Attachment not retained');
    });
  }, 90_000);

  it('hugs media and document pictures, badges the four kinds, and leaves stickers small', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
    const file = (id: string, filename: string, mimeType: string) => retainedMedia(id, filename, mimeType, mimeType === 'application/pdf' ? 12 : png.length);
    const photo = file('photo', 'a.png', 'image/png');
    const clip = file('clip', 'a.mp4', 'video/mp4');
    const scan = file('scan', 'scan.jpg', 'image/jpeg');
    const docclip = file('docclip', 'clip.mp4', 'video/mp4');
    const face = file('face', 'face.webp', 'image/webp');
    const notes = file('notes', 'notes.pdf', 'application/pdf');
    const byId = new Map([photo, clip, scan, docclip, face, notes].map((media) => [media.id, media]));
    const exporter = new ChatArchiveExportService({
      getMediaDownload: vi.fn(async (mediaId: string) => {
        const media = byId.get(mediaId);
        return media ? { media, chatId: 'chat', buffer: png } : null;
      })
    } as never, {} as never);
    const html = (await exporter.exportAuthorizedMessages({
      chatId: 'chat', chatTitle: 'Frames', format: 'html', presentation: 'embedded',
      messages: [
        message('photo', { messageType: 'image', hasMedia: true, media: [photo] }),
        message('clip', { messageType: 'video', hasMedia: true, media: [clip] }),
        message('scan', { messageType: 'document', hasMedia: true, media: [scan] }),
        message('docclip', { messageType: 'document', hasMedia: true, media: [docclip] }),
        message('face', { messageType: 'sticker', hasMedia: true, media: [face] }),
        message('notes', { messageType: 'document', hasMedia: true, media: [notes] })
      ]
    })).buffer.toString('utf8');
    expect(html).toContain('data-archive-message-type="image"');
    expect(html).toContain('data-archive-message-type="sticker"');
    expect(html).toContain('data-archive-badge="image"');
    expect(html).toContain('data-archive-badge="video"');
    expect(html).toContain('data-archive-badge="document-image"');
    expect(html).toContain('data-archive-badge="document-video"');
    expect(html).toContain('.archive-sticker img { display: block; width: 120px; height: auto; max-width: 100%; background: transparent; }');
    expect(html).not.toContain('width: 160px');
    expect(html).not.toContain('.archive-sticker img { width: 128px; }');
    expect(html).toContain('.archive-visual img, .archive-visual video { display: block; width: auto; height: auto; max-width: 100%; max-height: 200px; background: transparent;');
    expect(html).not.toContain('aspect-ratio: 16 / 10');
    expect(html).not.toContain('media-grid-preview');
    const stickerAt = html.indexOf('class="archive-sticker"');
    expect(stickerAt).toBeGreaterThan(-1);
    expect(html.slice(stickerAt, stickerAt + 500)).not.toContain('data-archive-enlarge');
    expect(html).toContain('download="notes.pdf"');
    expect(html).toContain('data-archive-enlarge="image"');
  });

  it('aligns and colors messages owned by the viewer identity instead of the bot session', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'chat',
      chatTitle: 'Viewer direction',
      format: 'html',
      presentation: 'embedded',
      deferredMedia: true,
      viewerIdentityIds: ['identity-alice'],
      messages: [
        message('viewer-owned', {
          searchDocumentId: 'viewer-message',
          waMsgId: 'viewer-message',
          fromMe: false
        }),
        message('bot-owned', {
          searchDocumentId: 'bot-message',
          waMsgId: 'bot-message',
          authorWid: 'bot@c.us',
          authorIdentity: {
            identityId: 'identity-bot',
            displayName: 'Bot',
            wids: ['bot@c.us'],
            lids: [],
            aliases: ['bot@c.us']
          },
          fromMe: true
        })
      ]
    })).buffer.toString('utf8');
    const viewerEntry = html.slice(
      html.indexOf('data-archive-message-id="viewer-message"'),
      html.indexOf('data-archive-message-id="bot-message"')
    );
    const botEntry = html.slice(html.indexOf('data-archive-message-id="bot-message"'));

    expect(viewerEntry).toContain('class="message-row outgoing"');
    expect(viewerEntry).toContain('viewer-owned');
    expect(botEntry).toContain('class="message-row incoming"');
    expect(botEntry).toContain('bot-owned');
  });

  it('aligns a verified private viewer on the right when a legacy counterpart row has no sender identity', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'private-chat',
      chatTitle: 'Bot conversation',
      format: 'html',
      presentation: 'embedded',
      deferredMedia: true,
      viewerIdentityIds: ['identity-human'],
      privateViewerPerspective: true,
      messages: [
        message('human-message', {
          searchDocumentId: 'human-message',
          waMsgId: 'human-message',
          authorIdentity: undefined,
          fromMe: false
        }),
        message('bot-message', {
          searchDocumentId: 'bot-message',
          waMsgId: 'bot-message',
          authorWid: 'bot@c.us',
          authorIdentity: {
            identityId: 'identity-bot',
            displayName: 'Bot',
            wids: ['bot@c.us'],
            lids: [],
            aliases: ['bot@c.us']
          },
          fromMe: true
        })
      ]
    })).buffer.toString('utf8');
    const humanEntry = html.slice(
      html.indexOf('data-archive-message-id="human-message"'),
      html.indexOf('data-archive-message-id="bot-message"')
    );
    const botEntry = html.slice(html.indexOf('data-archive-message-id="bot-message"'));

    expect(humanEntry).toContain('class="message-row outgoing"');
    expect(humanEntry).toContain('human-message');
    expect(botEntry).toContain('class="message-row incoming"');
    expect(botEntry).toContain('bot-message');
  });

  it('navigates rich HTML inside an opaque sandbox without blob URL navigation', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({ chatId: 'chat', chatTitle: 'Rich history', format: 'html',
      messages: Array.from({ length: 51 }, (_, index) => message(`sandbox-entry-${index}`, {
        searchDocumentId: `sandbox-${index}`, waMsgId: `sandbox-${index}`, timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index)),
      })) })).buffer.toString('utf8');
    await withArchiveHtmlPage('<!doctype html><body></body>', async page => {
      await page.evaluate(archiveHtml => {
        const document = window.document;
        const frame = window.document.createElement('iframe');
        frame.sandbox.add('allow-scripts', 'allow-downloads');
        frame.style.cssText = 'width: 100%; height: 700px';
        frame.src = URL.createObjectURL(new Blob([archiveHtml], { type: 'text/html' }));
        window.document.body.append(frame);
      }, html);
      const element = await page.waitForSelector('iframe');
      const frame = await element!.contentFrame();
      await frame!.waitForSelector('html.archive-enhanced');
      await frame!.click('[data-archive-media-link]');
      await frame!.waitForFunction(() => document.documentElement.dataset.archiveView === 'media');
      await frame!.click('[data-archive-messages-link]');
      await frame!.waitForFunction(() => document.documentElement.dataset.archiveView === 'messages');
      await frame!.evaluate(() => document.querySelector<HTMLInputElement>('#archive-order-oldest')!.click());
      await frame!.waitForFunction(() => document.documentElement.dataset.archiveStart === 'oldest');
      await frame!.evaluate(() => {
        const link = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[aria-label="Next message page"]')).find(candidate => candidate.getClientRects().length);
        link!.click();
      });
      expect(await frame!.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('.archive-message-page')).filter(page => !page.hidden).map(page => page.textContent))).toEqual([expect.stringContaining('sandbox-entry-50')]);
      expect(await element!.evaluate(el => el.getAttribute('sandbox'))).not.toContain('allow-same-origin');
    });
  }, 90_000);

  it('hands embedded section controls to a source-checked parent bridge', async () => {
    const attachment = retainedMedia('hosted-image', 'hosted.jpg', 'image/jpeg', 3);
    const service = new ChatArchiveExportService({
      getMediaDownload: vi.fn(async () => ({ media: attachment, chatId: 'chat', buffer: Buffer.from('img') }))
    } as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'chat', chatTitle: 'Hosted history', format: 'html', presentation: 'embedded',
      messages: [message('Hosted image', { media: [attachment], hasMedia: true })]
    })).buffer.toString('utf8');

    await withArchiveHtmlPage('<!doctype html><body></body>', async page => {
      await page.evaluate(archiveHtml => {
        const document = window.document;
        const states: unknown[] = [];
        (window as unknown as { archiveBridgeStates: unknown[] }).archiveBridgeStates = states;
        window.addEventListener('message', event => {
          const data = event.data as Record<string, unknown> | null;
          if (!data || data.channel !== 'topomare.archive' || data.version !== 1) return;
          if (data.type === 'ready') {
            (event.source as Window | null)?.postMessage({ channel: 'topomare.archive', version: 1, type: 'host-ready' }, '*');
          } else if (data.type === 'state') states.push(data);
        });
        const frame = document.createElement('iframe');
        frame.sandbox.add('allow-scripts', 'allow-downloads');
        frame.style.cssText = 'width: 100%; height: 700px';
        frame.src = URL.createObjectURL(new Blob([archiveHtml], { type: 'text/html' }));
        document.body.append(frame);
      }, html);
      const element = await page.waitForSelector('iframe');
      const frame = await element!.contentFrame();
      await frame!.waitForSelector('html.archive-hosted-controls');
      expect(await frame!.$eval('.tabs', element => getComputedStyle(element).display)).toBe('none');
      await page.waitForFunction(() => (window as unknown as { archiveBridgeStates: Array<{ view?: string }> }).archiveBridgeStates.some(state => state.view === 'messages'));

      const stateCount = await page.evaluate(() => (window as unknown as { archiveBridgeStates: unknown[] }).archiveBridgeStates.length);
      await element!.evaluate(frameElement => (frameElement as HTMLIFrameElement).contentWindow?.postMessage({
        channel: 'topomare.archive', version: 1, type: 'set-section', view: 'messages'
      }, '*'));
      await page.waitForFunction((count) => (window as unknown as { archiveBridgeStates: unknown[] }).archiveBridgeStates.length > count, {}, stateCount);
      expect(await frame!.evaluate(() => document.activeElement?.classList.contains('archive-message-page'))).toBe(false);

      await element!.evaluate(frameElement => (frameElement as HTMLIFrameElement).contentWindow?.postMessage({
        channel: 'topomare.archive', version: 1, type: 'set-section', view: 'media'
      }, '*'));
      await frame!.waitForFunction(() => document.documentElement.dataset.archiveView === 'media');
      expect(await frame!.evaluate(() => document.activeElement?.id)).toBe('media-panel');
      expect(await frame!.$eval('#media-panel', element => getComputedStyle(element).outlineStyle)).toBe('none');
      expect(await frame!.$eval('main', element => element.getBoundingClientRect().width / innerWidth))
        .toBeGreaterThan(0.95);
      await page.waitForFunction(() => (window as unknown as { archiveBridgeStates: Array<{ view?: string; mediaCount?: number }> }).archiveBridgeStates.some(state => state.view === 'media' && state.mediaCount === 1));
    });
  }, 90_000);

  it('hands a clicked quote target to the host message locator', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'chat', chatTitle: 'Quoted history', format: 'html', presentation: 'embedded', deferredMedia: true,
      messages: [
        message('original', { searchDocumentId: 'opaque-original', waMsgId: 'opaque-original',
          reactions: [{ sourceMessageId: 'opaque-reaction', reactorWid: 'opaque-reactor', emoji: '👍', removed: false,
            timestamp: new Date('2026-06-01T10:02:00.000Z'), reactorIdentity: { identityId: 'reactor', displayName: 'Bea', wids: [], lids: [], aliases: [] } }],
          objectStateEvents: [{ id: 'opaque-state-row', sourceWaMsgId: 'opaque-state', targetWaMsgId: 'opaque-original',
            eventKind: 'POLL_VOTE', actorWid: 'opaque-voter',
            actorIdentity: { identityId: 'voter', displayName: 'Carlos', wids: [], lids: [], aliases: [] },
            payload: { version: 1, kind: 'poll_vote', selectedOptions: [{ name: 'Yes' }] },
            occurredAt: new Date('2026-06-01T10:03:00.000Z'), removed: false }] }),
        message('reply', { searchDocumentId: 'opaque-reply', waMsgId: 'opaque-reply',
          replyTo: { messageId: 'opaque-original', bodyText: 'original', messageType: 'chat', hasMedia: false } })
      ]
    })).buffer.toString('utf8');

    await withArchiveHtmlPage('<!doctype html><body></body>', async page => {
      await page.evaluate(archiveHtml => {
        (window as unknown as { archiveQuoteTargets: string[] }).archiveQuoteTargets = [];
        window.addEventListener('message', event => {
          const data = event.data as Record<string, unknown> | null;
          if (!data || data.channel !== 'topomare.archive' || data.version !== 1) return;
          if (data.type === 'ready') {
            (event.source as Window | null)?.postMessage({ channel: 'topomare.archive', version: 1, type: 'host-ready' }, '*');
          } else if (data.type === 'show-message' && typeof data.messageId === 'string') {
            (window as unknown as { archiveQuoteTargets: string[] }).archiveQuoteTargets.push(data.messageId);
          }
        });
        const frame = document.createElement('iframe');
        frame.sandbox.add('allow-scripts', 'allow-downloads');
        frame.src = URL.createObjectURL(new Blob([archiveHtml], { type: 'text/html' }));
        document.body.append(frame);
      }, html);
      const element = await page.waitForSelector('iframe');
      const frame = await element!.contentFrame();
      await frame!.waitForSelector('html.archive-hosted-controls');
      expect(await frame!.$$eval('.quote-link', elements => elements.length)).toBe(3);
      await frame!.$$eval('.quote-link', elements => elements.forEach(element => (element as HTMLButtonElement).click()));
      await page.waitForFunction(() => (window as unknown as { archiveQuoteTargets: string[] }).archiveQuoteTargets.length === 3);
      expect(await page.evaluate(() => (window as unknown as { archiveQuoteTargets: string[] }).archiveQuoteTargets))
        .toEqual(['opaque-original', 'opaque-original', 'opaque-original']);
    });
  }, 90_000);

  it('keeps authorized avatars and marks pre-truncated exports as partial', async () => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const avatar = 'data:image/png;base64,iVBORw0KGgo=';
    const messages = [
      message('newer', { searchDocumentId: 'opaque-newer', waMsgId: 'opaque-newer', timestamp: new Date('2026-06-03T10:00:00.000Z') }),
      message('newest', { searchDocumentId: 'opaque-newest', waMsgId: 'opaque-newest', timestamp: new Date('2026-06-04T10:00:00.000Z') })
    ];
    const document = await service.exportAuthorizedMessages({
      chatId: 'chat', chatTitle: 'Bounded history', format: 'html', messages,
      avatarDataUrls: new Map([['identity-alice', avatar]]), totalMessageCount: 5,
      omittedRange: { firstMessageAt: new Date('2026-06-01T10:00:00.000Z'), lastMessageAt: new Date('2026-06-02T10:00:00.000Z') },
      overflowStrategy: 'truncate_oldest', maxBytes: 5 * 1024 * 1024
    });
    const html = document.buffer.toString('utf8');

    expect(document.filename).toBe('bounded-history-archive-partial.html');
    expect(document.coverage).toMatchObject({ completeness: 'partial', totalMessageCount: 5,
      includedMessageCount: 2, omittedMessageCount: 3, overflowStrategy: 'truncate_oldest' });
    expect(html).toContain(avatar);
    expect(html).toContain('newer');
    expect(html).toContain('newest');
  });

  it.each(['messages', 'media'] as const)('starts only the voice note player selected in %s', async view => {
    const service = new ChatArchiveExportService({} as never, {} as never);
    const media = retainedMedia('voice-note', 'voice.ogg', 'audio/ogg', 4);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'chat', chatTitle: 'Voice notes', format: 'html', presentation: 'embedded',
      deferredMedia: true, mediaBrowser: view === 'media', messages: [message('Voice note', { hasMedia: true, media: [media] })]
    })).buffer.toString();
    await withArchiveHtmlPage(html, async page => {
      const actions = await page.evaluate(async panel => {
        const channel = { channel: 'topomare.archive', version: 1 };
        const players = [...document.querySelectorAll<HTMLAudioElement>('audio[data-archive-media-id="voice-note"]')];
        const button = document.querySelector<HTMLButtonElement>(`#${panel}-panel [data-archive-load-media="voice-note"]`)!;
        const starts: string[] = [];
        for (const player of players) {
          player.play = async () => {
            starts.push(player.closest('#messages-panel') ? 'messages' : 'media');
          };
        }
        await new Promise<void>(resolve => {
          const loaded = new MutationObserver(() => {
            if (players.every(player => player.src)) {
              loaded.disconnect();
              resolve();
            }
          });
          for (const player of players) loaded.observe(player, { attributeFilter: ['src'] });
          let clicked = false;
          const onRequest = (event: MessageEvent) => {
            if (event.data?.type === 'state' && event.data.view === panel && !clicked) {
              clicked = true;
              button.click();
            }
            if (event.data?.type !== 'request-media' || event.data.mediaId !== 'voice-note') return;
            window.removeEventListener('message', onRequest);
            window.postMessage({ ...channel, type: 'media-ready', mediaId: 'voice-note',
              mimeType: 'audio/ogg', buffer: new ArrayBuffer(4) }, '*');
          };
          window.addEventListener('message', onRequest);
          window.postMessage({ ...channel, type: 'host-ready' }, '*');
          window.postMessage({ ...channel, type: 'set-section', view: panel }, '*');
        });
        const playing = players.find(player => player.closest(`#${panel}-panel`))!;
        let pauses = 0;
        playing.pause = () => { pauses++; };
        playing.dispatchEvent(new Event('play'));
        const next = panel === 'messages' ? 'media' : 'messages';
        await new Promise<void>(resolve => {
          const onSection = (event: MessageEvent) => {
            if (event.data?.type !== 'state' || event.data.view !== next) return;
            window.removeEventListener('message', onSection);
            resolve();
          };
          window.addEventListener('message', onSection);
          window.postMessage({ ...channel, type: 'set-section', view: next }, '*');
        });
        return { ready: players.map(player => Boolean(player.src) && !player.hidden), starts, pauses };
      }, view);
      expect(actions.ready).toEqual([true, true]);
      expect(actions.starts).toEqual([view]);
      expect(actions.pauses).toBe(1);
    });
  });

  it('renders deferred images and user-loaded clips without reading media bytes', async () => {
    const getMediaDownload = vi.fn(() => { throw new Error('browser pages must not embed files'); });
    const service = new ChatArchiveExportService({ getMediaDownload } as never, {} as never);
    const html = (await service.exportAuthorizedMessages({ chatId: 'chat', chatTitle: 'Deferred', format: 'html', presentation: 'embedded', deferredMedia: true,
      messages: [message('image', { searchDocumentId: 'doc-image', waMsgId: 'doc-image', media: [retainedMedia('photo', 'photo.jpg', 'image/jpeg', 3)], hasMedia: true }),
        message('clip', { searchDocumentId: 'doc-video', waMsgId: 'doc-video', media: [retainedMedia('clip', 'clip.mp4', 'video/mp4', 3)], hasMedia: true }),
        message('', { searchDocumentId: 'doc-pdf', waMsgId: 'doc-pdf', messageType: 'document', media: [retainedMedia('pdf', 'report.pdf', 'application/pdf', 3)], hasMedia: true,
          replyTo: { messageId: 'doc-image', bodyText: 'image', messageType: 'image', hasMedia: true } })] })).buffer.toString('utf8');
    expect(getMediaDownload).not.toHaveBeenCalled();
    expect(html).toContain('data-archive-media-id="photo"');
    expect(html).toContain('data-archive-load-media="clip"');
    expect(html).toContain('data-archive-message-id="doc-image"');
    expect(html).toContain('report.pdf');
    expect(html).toContain('data-archive-host-action="download-media" data-archive-media-id="pdf"');
    expect(html).toContain('class="quote quote-link" data-archive-host-action="show-message" data-archive-message-id="doc-image"');
    expect(html).toContain('Go to message');
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("img-src 'self' data: blob:");
    expect(html).not.toContain('src="data:image');
    expect(html).not.toContain('src="archive-deferred:');
  });

  it('renders chat-wide media actions and explicit unavailable reasons', async () => {
    const retained = { ...retainedMedia('retained-media', 'photo.jpg', 'image/jpeg', 3), availability: 'retained' as const };
    const media = [
      retained,
      { ...retainedMedia('oversized-media', 'large.mp4', 'video/mp4', 30 * 1024 * 1024), hasBinary: false, availability: 'oversized' as const },
      { ...retainedMedia('expired-media', 'old.mp4', 'video/mp4', 8), hasBinary: false, availability: 'expired' as const },
      { ...retainedMedia('missing-media', 'media.bin', 'application/octet-stream', 0), hasBinary: false, availability: 'capture_missing' as const }
    ];
    const service = new ChatArchiveExportService({
      getMediaDownload: vi.fn(async () => ({ media: retained, chatId: 'chat', buffer: Buffer.from('img') }))
    } as never, {} as never);
    const html = (await service.exportAuthorizedMessages({
      chatId: 'chat', chatTitle: 'All media', format: 'html', presentation: 'embedded', mediaBrowser: true,
      messages: media.map((entry, index) => message(`media-${index}`, {
        searchDocumentId: `message-${index}`, waMsgId: `message-${index}`, media: [entry], hasMedia: true
      }))
    })).buffer.toString('utf8');

    expect(html).toContain('data-archive-media-browser="true"');
    expect(html).toContain('data-archive-message-id="message-0"');
    expect(html).toContain('data-archive-media-id="retained-media"');
    expect(html).toContain('Attachment too large to retain');
    expect(html).toContain('Attachment expired under the retention policy');
    expect(html).toContain('WhatsApp reported media, but the attachment was not captured');
    expect(occurrences(html, 'data-archive-host-action="download-media"')).toBe(1);
  });

  it('keeps the complete chronological transcript readable when HTML enhancement is unavailable', async () => {
    const archived = Array.from({ length: 51 }, (_, index) => message(`fallback-entry-${String(index).padStart(3, '0')}`, {
      searchDocumentId: `search-fallback-${index}`,
      waMessageId: `row-fallback-${index}`,
      waMsgId: `msg-fallback-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index))
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);
    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    await withArchiveHtmlPage(html, async (page) => {
      await page.setJavaScriptEnabled(false);
      await loadArchiveHtml(page, html);
      expect(await visibleArchiveMessageTexts(page, 'fallback-entry-')).toEqual(
        range(50, 0, -1).map((index) => `fallback-entry-${String(index).padStart(3, '0')}`)
      );
      expect(await page.evaluate(() => ({
        enhanced: document.documentElement.classList.contains('archive-enhanced'),
        visibleStartingControls: Array.from(document.querySelectorAll('.archive-order-controls'))
          .some((element) => element.getClientRects().length > 0),
        visiblePageControls: Array.from(document.querySelectorAll('.message-pagination'))
          .some((element) => element.getClientRects().length > 0)
      }))).toEqual({
        enhanced: false,
        visibleStartingControls: false,
        visiblePageControls: false
      });
    });
  }, 90_000);

  it('returns rich HTML media to its chronological message page from either starting position', async () => {
    const attachment = retainedMedia('age-sort-image', 'age-sort.jpg', 'image/jpeg', 3);
    const archived = Array.from({ length: 101 }, (_, index) => message(`media-age-sort-entry-${String(index).padStart(3, '0')}`, {
      searchDocumentId: `search-media-age-sort-${index}`,
      waMessageId: `row-media-age-sort-${index}`,
      waMsgId: `msg-media-age-sort-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index)),
      ...(index === 99
        ? { messageType: 'image', hasMedia: true, media: [attachment] }
        : {})
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived),
      getMediaDownload: vi.fn(async () => ({
        media: attachment,
        chatId: 'group@g.us',
        buffer: Buffer.from('img')
      }))
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    assertStaticHtmlStartingPointControls(html);
    expect(occurrences(html, '<script>')).toBe(1);
    await withArchiveHtmlPage(html, async (page) => {
      await clickVisibleArchiveLink(page, 'media (1)');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Media');
      expect(await visibleArchiveLinkTexts(page, 'show messages')).toEqual([
        expect.stringMatching(/Page 1\b/)
      ]);
      await clickVisibleArchiveLink(page, 'show messages');
      expect(await visibleArchiveMessageTexts(page, 'media-age-sort-entry-')).toContain('media-age-sort-entry-099');
      expect(await focusedArchiveMessageText(page)).toBe('media-age-sort-entry-099');

      await loadArchiveHtml(page, html);
      await selectArchiveStartingPoint(page, 'oldest');
      await clickVisibleArchiveLink(page, 'media (1)');
      expect(await visibleArchiveLinkTexts(page, 'show messages')).toEqual([
        expect.stringMatching(/Page 2\b/)
      ]);
      await clickVisibleArchiveLink(page, 'show messages');
      expect(await visibleArchiveMessageTexts(page, 'media-age-sort-entry-')).toContain('media-age-sort-entry-099');
      expect(await focusedArchiveMessageText(page)).toBe('media-age-sort-entry-099');
    });
  }, 90_000);

  it('keeps one full chronological HTML document when the retired outer-part option is provided', async () => {
    const archived = Array.from({ length: 102 }, (_, index) => message(`multipart-age-sort-${String(index).padStart(3, '0')}`, {
      searchDocumentId: `search-multipart-age-sort-${index}`,
      waMessageId: `row-multipart-age-sort-${index}`,
      waMsgId: `msg-multipart-age-sort-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index))
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxTimelineEntriesPerPart: 51
    });

    expect(set.documents).toHaveLength(1);
    const html = set.documents[0]!.buffer.toString('utf8');
    assertStaticHtmlStartingPointControls(html);
    expect(html).toContain('Page 1 of 3');
    expect(html).toContain('Page 3 of 3');
    expect(occurrences(html, '<script>')).toBe(1);
    for (const row of archived) {
      expect(occurrences(html, row.bodyText)).toBe(1);
    }

    const labels = (indices: number[]) => indices.map((index) =>
      `multipart-age-sort-${String(index).padStart(3, '0')}`
    );
    await withArchiveHtmlPage(html, async (page) => {
      expect(await visibleArchiveMessageTexts(page, 'multipart-age-sort-')).toEqual(labels(range(101, 52, -1)));
      expect(await currentArchivePageEdge(page)).toBe('top');
      await selectArchiveStartingPoint(page, 'oldest');
      expect(await visibleArchiveMessageTexts(page, 'multipart-age-sort-')).toEqual(labels(range(0, 49)));
      expect(await currentArchivePageEdge(page)).toBe('top');
    });
  }, 90_000);

  it('keeps a one-page rich HTML archive free of redundant page controls', async () => {
    const archived = Array.from({ length: 50 }, (_, index) => message(`single-ui-page-${String(index).padStart(3, '0')}`, {
      searchDocumentId: `search-single-ui-page-${index}`,
      waMessageId: `row-single-ui-page-${index}`,
      waMsgId: `msg-single-ui-page-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index))
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    expect(html).toContain('single-ui-page-000');
    expect(html).toContain('single-ui-page-049');
    expect(html).not.toContain('aria-label="Message page navigation"');
    expect(html).not.toContain('Page 1 of 1');
  });

  it('retains the media tab and its conversation switch when the message view is paginated', async () => {
    const attachment = retainedMedia('page-two-image', 'page-two.jpg', 'image/jpeg', 3);
    const archived = Array.from({ length: 51 }, (_, index) => message(`media-page-entry-${String(index).padStart(3, '0')}`, {
      searchDocumentId: `search-media-page-${index}`,
      waMessageId: `row-media-page-${index}`,
      waMsgId: `msg-media-page-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index)),
      ...(index === 50
        ? { messageType: 'image', hasMedia: true, media: [attachment] }
        : {})
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived),
      getMediaDownload: vi.fn(async () => ({
        media: attachment,
        chatId: 'group@g.us',
        buffer: Buffer.from('img')
      }))
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    expect(html).toContain('Page 2 of 2');
    expect(html).toContain('Media (1)');
    expect(html).toContain('id="media-panel"');
    expect(html).toContain('class="media-conversation-link" href="#archive-view-message-newest-page-1"');
    expect(occurrences(html, 'data:image/jpeg;base64,aW1n')).toBe(1);
    expect(occurrences(html, 'page-two.jpg')).toBeGreaterThanOrEqual(1);
  });

  it('ignores the retired outer-part boundary and keeps one internally paginated HTML document', async () => {
    const archived = Array.from({ length: 102 }, (_, index) => message(`multipart-ui-page-${String(index).padStart(3, '0')}`, {
      searchDocumentId: `search-multipart-ui-${index}`,
      waMessageId: `row-multipart-ui-${index}`,
      waMsgId: `msg-multipart-ui-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index))
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxTimelineEntriesPerPart: 51
    });

    expect(set.documents).toHaveLength(1);
    const html = set.documents[0]!.buffer.toString('utf8');
    expect(html).toContain('Page 1 of 3');
    expect(html).toContain('Page 2 of 3');
    expect(html).toContain('Page 3 of 3');
    expect(html).toContain('multipart-ui-page-000');
    expect(html).toContain('multipart-ui-page-101');
    expect(set.documents[0]).not.toHaveProperty('part');
  });

  it('keeps more than the former 500-entry boundary in one HTML document', async () => {
    const archived = Array.from({ length: 501 }, (_, index) => message(`default-boundary-${index}`, {
      searchDocumentId: `search-default-${index}`,
      waMessageId: `row-default-${index}`,
      waMsgId: `msg-default-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, index))
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    });

    expect(set.documents).toHaveLength(1);
    expect(set.documents[0]).toMatchObject({ messageCount: 501, filename: 'launch-group-archive.html' });
    expect(set.documents[0]!.buffer.toString('utf8')).toContain('Page 11 of 11');
  });

  it('exports an empty archive as one self-contained HTML document', async () => {
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({ messageCount: 0, bodyCharacterCount: 0 })),
      listMessages: vi.fn(async () => [])
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    });

    expect(set).toMatchObject({ messageCount: 0 });
    expect(set.documents).toHaveLength(1);
    expect(set.documents[0]).toMatchObject({
      filename: 'launch-group-archive.html',
      messageCount: 0
    });
    expect(set.documents[0]).not.toHaveProperty('part');
    const html = set.documents[0]!.buffer.toString('utf8');
    expect(html).toContain('Messages: 0');
    expect(html).toContain('<div class="archive-message-page-entries">');
  });

  it('rejects an unsafe single-document HTML render estimate before loading rows', async () => {
    const listMessages = vi.fn();
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({
        messageCount: 1,
        bodyCharacterCount: MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS
      })),
      listMessages
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    await expect(service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).rejects.toMatchObject({
      code: 'archive_export_render_limit_exceeded',
      maxEstimatedCharacters: MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS
    });
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('wraps a non-HTML export as one compatible document set', async () => {
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('one'), message('two')])
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'txt'
    });

    expect(set).toMatchObject({
      format: 'txt',
      messageCount: 2,
      documents: [{
        filename: 'launch-group-archive.txt',
        format: 'txt',
        messageCount: 2
      }]
    });
    expect(set.documents[0]).not.toHaveProperty('part');
  });

  it('keeps the globally ordered rich timeline in one file without losing target context or poll transitions', async () => {
    const poll = message('Where should we meet?', {
      waMsgId: 'poll-paginated',
      timestamp: messageAt(0),
      messageType: 'poll_creation',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Where should we meet?',
          options: [{ id: 'beach', name: 'Beach', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      },
      reactions: [{
        sourceMessageId: 'reaction-paginated',
        reactorWid: 'bob@c.us',
        reactorIdentity: {
          identityId: 'identity-bob',
          displayName: 'Bob',
          wids: ['bob@c.us'],
          lids: [],
          aliases: ['bob@c.us']
        },
        emoji: '👍',
        removed: false,
        timestamp: messageAt(1)
      }],
      objectStateEvents: [{
        id: 'vote-row-paginated',
        sourceWaMsgId: 'vote-paginated',
        targetWaMsgId: 'poll-paginated',
        eventKind: 'POLL_VOTE',
        actorWid: 'bob@c.us',
        actorIdentity: {
          identityId: 'identity-bob',
          displayName: 'Bob',
          wids: ['bob@c.us'],
          lids: [],
          aliases: ['bob@c.us']
        },
        payload: {
          version: 1,
          kind: 'poll_vote',
          selectedOptions: [{ id: 'beach', name: 'Beach', ordinal: 1 }]
        },
        occurredAt: messageAt(2),
        removed: false
      }]
    });
    const later = message('Later primary message', {
      searchDocumentId: 'search-later',
      waMessageId: 'row-later',
      waMsgId: 'msg-later',
      timestamp: messageAt(3)
    });
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [poll, later])
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxTimelineEntriesPerPart: 1
    });

    expect(set.messageCount).toBe(2);
    expect(set.documents).toHaveLength(1);
    const html = set.documents[0]!.buffer.toString('utf8');
    expect(html).toContain('Bob reacted to:');
    expect(html).toContain('Where should we meet?');
    expect(html).toContain('Bob voted in:');
    expect(html).toContain('Beach');
    expect(html).toContain('Later primary message');
  });

  it('downloads portable media once globally and emits all referenced assets in the one HTML file', async () => {
    const aliceMedia = retainedMedia('part-alice-image', 'alice.jpg', 'image/jpeg', 3);
    const bobMedia = retainedMedia('part-bob-image', 'bob.jpg', 'image/jpeg', 3);
    const bobIdentity = {
      identityId: 'identity-bob',
      displayName: 'Bob',
      wids: ['bob@c.us'],
      lids: [],
      aliases: ['bob@c.us']
    };
    const rows = [
      message('Alice image', {
        waMsgId: 'alice-image-message',
        timestamp: messageAt(0),
        messageType: 'image',
        hasMedia: true,
        media: [aliceMedia]
      }),
      message('Bob image', {
        searchDocumentId: 'search-bob-image',
        waMessageId: 'row-bob-image',
        waMsgId: 'bob-image-message',
        timestamp: messageAt(1),
        authorWid: 'bob@c.us',
        authorIdentity: bobIdentity,
        messageType: 'image',
        hasMedia: true,
        media: [bobMedia]
      })
    ];
    const mediaBuffers = new Map([
      [aliceMedia.id, Buffer.from('ali')],
      [bobMedia.id, Buffer.from('bob')]
    ]);
    const getMediaDownload = vi.fn(async (mediaId: string) => ({
      media: rows.flatMap((row) => row.media ?? []).find((media) => media.id === mediaId),
      chatId: 'group@g.us',
      buffer: mediaBuffers.get(mediaId)
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => rows),
      getMediaDownload,
      avatarDataUrlsForMessages: vi.fn(async () => new Map([
        ['identity-alice', 'data:image/jpeg;base64,YWxpY2UtYXZhdGFy'],
        ['identity-bob', 'data:image/jpeg;base64,Ym9iLWF2YXRhcg==']
      ]))
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const set = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxTimelineEntriesPerPart: 1,
      maxEmbeddedMediaBytes: 6
    });

    expect(getMediaDownload.mock.calls.map(([mediaId]) => mediaId)).toEqual([
      'part-alice-image',
      'part-bob-image'
    ]);
    expect(set.documents).toHaveLength(1);
    const html = set.documents[0]!.buffer.toString('utf8');
    expect(html).toContain('data:image/jpeg;base64,Ym9i');
    expect(html).toContain('data:image/jpeg;base64,Ym9iLWF2YXRhcg==');
    expect(html).toContain('data:image/jpeg;base64,YWxp');
    expect(html).toContain('data:image/jpeg;base64,YWxpY2UtYXZhdGFy');
  });

  it('truncates the oldest messages until one HTML file fits the byte limit', async () => {
    const archived = Array.from({ length: 4 }, (_, index) => message(
      `${index}-${String.fromCharCode(65 + index).repeat(2_000)}`,
      {
        searchDocumentId: `search-sized-${index}`,
        waMessageId: `row-sized-${index}`,
        waMsgId: `sized-${index}`,
        timestamp: messageAt(index)
      }
    ));
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );
    const newestTwo = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxMessages: 2,
      overflowStrategy: 'truncate_oldest'
    });

    const document = await service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxBytes: newestTwo.buffer.length,
      overflowStrategy: 'truncate_oldest'
    });

    expect(document.documents).toHaveLength(1);
    expect(document.documents[0]!.buffer.length).toBeLessThanOrEqual(newestTwo.buffer.length);
    expect(document.documents[0]).toMatchObject({
      filename: 'launch-group-archive-partial.html',
      messageCount: 2,
      coverage: {
        completeness: 'partial',
        totalMessageCount: 4,
        includedMessageCount: 2,
        omittedMessageCount: 2,
        includedRange: {
          firstMessageAt: messageAt(2),
          lastMessageAt: messageAt(3)
        },
        omittedRange: {
          firstMessageAt: messageAt(0),
          lastMessageAt: messageAt(1)
        },
        overflowStrategy: 'truncate_oldest'
      }
    });
    const html = document.documents[0]!.buffer.toString('utf8');
    expect(html).not.toContain('0-AAAA');
    expect(html).not.toContain('1-BBBB');
    expect(html).toContain('2-CCCC');
    expect(html).toContain('3-DDDD');
    expect(html.indexOf('3-DDDD')).toBeLessThan(html.indexOf('2-CCCC'));
  });

  it('keeps a complete archive when its rendered document fits the exact byte cap', async () => {
    const archived = [
      message('exact-old', { waMsgId: 'exact-old', timestamp: messageAt(0) }),
      message('exact-new', { waMsgId: 'exact-new', timestamp: messageAt(1) })
    ];
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);
    const complete = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      overflowStrategy: 'truncate_oldest'
    });

    const exact = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxBytes: complete.buffer.length,
      overflowStrategy: 'truncate_oldest'
    });

    expect(exact.buffer.length).toBe(complete.buffer.length);
    expect(exact).toMatchObject({
      filename: 'launch-group-archive.html',
      messageCount: 2,
      coverage: {
        completeness: 'complete',
        totalMessageCount: 2,
        includedMessageCount: 2,
        omittedMessageCount: 0,
        omittedRange: null,
        overflowStrategy: null
      }
    });
  });

  it('prioritizes embedded media belonging to the newest retained suffix', async () => {
    const oldImage = retainedMedia('old-image', 'old.jpg', 'image/jpeg', 4);
    const newAudio = retainedMedia('new-audio', 'new.ogg', 'audio/ogg', 4);
    const archived = [
      message('old image', {
        waMsgId: 'old-image-message',
        timestamp: messageAt(0),
        messageType: 'image',
        hasMedia: true,
        media: [oldImage]
      }),
      message('new audio', {
        waMsgId: 'new-audio-message',
        timestamp: messageAt(1),
        messageType: 'audio',
        hasMedia: true,
        media: [newAudio]
      })
    ];
    const getMediaDownload = vi.fn(async (mediaId: string) => ({
      media: mediaId === oldImage.id ? oldImage : newAudio,
      chatId: 'group@g.us',
      buffer: Buffer.from(mediaId === oldImage.id ? 'old!' : 'new!')
    }));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived),
      getMediaDownload
    } as never, { canReadChat: vi.fn(async () => true) } as never);
    const newestOnly = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxMessages: 1,
      maxEmbeddedMediaBytes: 4,
      overflowStrategy: 'truncate_oldest'
    });
    getMediaDownload.mockClear();

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxBytes: newestOnly.buffer.length,
      maxEmbeddedMediaBytes: 4,
      overflowStrategy: 'truncate_oldest'
    });

    expect(document.messageCount).toBe(1);
    expect(getMediaDownload.mock.calls.map(([mediaId]) => mediaId)).toEqual(['new-audio']);
    expect(document.buffer.toString('utf8')).toContain('data:audio/ogg;base64,bmV3IQ==');
  });

  it('prioritizes and retains avatars belonging to the newest byte-fitted suffix', async () => {
    const oldIdentity = {
      identityId: 'identity-old-avatar',
      displayName: 'Old Avatar',
      referenceWid: 'old-avatar@c.us',
      wids: ['old-avatar@c.us'],
      lids: [],
      aliases: ['old-avatar@c.us']
    };
    const newIdentity = {
      identityId: 'identity-new-avatar',
      displayName: 'New Avatar',
      referenceWid: 'new-avatar@c.us',
      wids: ['new-avatar@c.us'],
      lids: [],
      aliases: ['new-avatar@c.us']
    };
    const archived = [
      message(`old-avatar-${'A'.repeat(2_000)}`, {
        waMsgId: 'old-avatar-message',
        timestamp: messageAt(0),
        authorWid: 'old-avatar@c.us',
        authorIdentity: oldIdentity
      }),
      message(`new-avatar-${'B'.repeat(2_000)}`, {
        waMsgId: 'new-avatar-message',
        timestamp: messageAt(1),
        authorWid: 'new-avatar@c.us',
        authorIdentity: newIdentity
      })
    ];
    const avatarDataUrlsForMessages = vi.fn(async () => new Map([
      ['identity-old-avatar', 'data:image/jpeg;base64,b2xk'],
      ['identity-new-avatar', 'data:image/jpeg;base64,bmV3']
    ]));
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived),
      avatarDataUrlsForMessages
    } as never, { canReadChat: vi.fn(async () => true) } as never);
    const newestOnly = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxMessages: 1,
      overflowStrategy: 'truncate_oldest'
    });
    avatarDataUrlsForMessages.mockClear();

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxBytes: newestOnly.buffer.length,
      overflowStrategy: 'truncate_oldest'
    });

    expect(document.messageCount).toBe(1);
    expect(avatarDataUrlsForMessages).toHaveBeenCalledWith(
      [archived[1], archived[0]],
      {
        maxDataUrlCharacters: 2 * 1024 * 1024,
        prioritizeMessageOrder: true
      }
    );
    const html = document.buffer.toString('utf8');
    expect(html).toContain('data:image/jpeg;base64,bmV3');
    expect(html).not.toContain('data:image/jpeg;base64,b2xk');
  });

  it('shrinks to a render-safe newest suffix before enforcing its byte cap', async () => {
    const archived = [
      message('A'.repeat(8_500_000), { waMsgId: 'render-old', timestamp: messageAt(0) }),
      message('B'.repeat(8_500_000), { waMsgId: 'render-new', timestamp: messageAt(1) })
    ];
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({
        messageCount: 2,
        bodyCharacterCount: 17_000_000
      })),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxBytes: 12 * 1024 * 1024,
      overflowStrategy: 'truncate_oldest'
    });

    expect(document.buffer.length).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(document).toMatchObject({
      messageCount: 1,
      coverage: {
        completeness: 'partial',
        totalMessageCount: 2,
        includedMessageCount: 1,
        omittedMessageCount: 1,
        overflowStrategy: 'truncate_oldest'
      }
    });
    const html = document.buffer.toString('utf8');
    expect(html).not.toContain('AAAA');
    expect(html).toContain('BBBB');
  }, 15_000);

  it('rejects a full HTML file that exceeds the byte limit when truncation was not requested', async () => {
    const archived = [
      message('A'.repeat(2_000), { waMsgId: 'sized-a', timestamp: messageAt(0) }),
      message('B'.repeat(2_000), {
        searchDocumentId: 'search-sized-b',
        waMessageId: 'row-sized-b',
        waMsgId: 'sized-b',
        timestamp: messageAt(1)
      })
    ];
    const oneMessageService = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived.slice(0, 1))
    } as never, { canReadChat: vi.fn(async () => true) } as never);
    const single = await oneMessageService.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    });
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => archived)
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    await expect(service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxTimelineEntriesPerPart: 2,
      maxBytes: single.documents[0]!.buffer.length
    })).rejects.toMatchObject({
      code: 'archive_export_too_large',
      filename: 'launch-group-archive.html',
      messageCount: 2,
      maxBytes: single.documents[0]!.buffer.length
    });
  });

  it('returns the typed size error when a single timeline entry cannot fit one document', async () => {
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('one')])
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    await expect(service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxBytes: 1
    })).rejects.toMatchObject({
      code: 'archive_export_too_large',
      filename: 'launch-group-archive.html',
      messageCount: 1,
      maxBytes: 1
    });
  });

  it('does not truncate away the newest message when that message alone exceeds the byte cap', async () => {
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('old'), message('new')])
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    await expect(service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxBytes: 1,
      overflowStrategy: 'truncate_oldest'
    })).rejects.toMatchObject({
      code: 'archive_export_too_large',
      filename: 'launch-group-archive-partial.html',
      messageCount: 1,
      maxBytes: 1,
      coverage: {
        completeness: 'partial',
        totalMessageCount: 2,
        includedMessageCount: 1,
        omittedMessageCount: 1,
        overflowStrategy: 'truncate_oldest'
      }
    });
  });

  it('rejects an oversized full HTML file instead of silently dropping embedded media', async () => {
    const attachment = retainedMedia('large-inline-image', 'large.jpg', 'image/jpeg', 2_000);
    const row = message('Image caption', {
      waMsgId: 'large-inline-image-message',
      messageType: 'image',
      hasMedia: true,
      media: [attachment]
    });
    const getMediaDownload = vi.fn(async () => ({
      media: attachment,
      chatId: 'group@g.us',
      buffer: Buffer.alloc(2_000, 1)
    }));
    const serviceWithoutMedia = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [row])
    } as never, { canReadChat: vi.fn(async () => true) } as never);
    const withoutMedia = await serviceWithoutMedia.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxEmbeddedMediaBytes: 0
    });
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [row]),
      getMediaDownload
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    await expect(service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxBytes: withoutMedia.documents[0]!.buffer.length + 32,
      maxEmbeddedMediaBytes: 2_000
    })).rejects.toMatchObject({
      code: 'archive_export_too_large',
      filename: 'launch-group-archive.html',
      messageCount: 1,
      maxBytes: withoutMedia.documents[0]!.buffer.length + 32
    });

    expect(getMediaDownload).toHaveBeenCalledOnce();
  });

  it.each([0, 2_001, 1.5])('rejects invalid HTML timeline part size %s before loading rows', async (maxTimelineEntriesPerPart) => {
    const listMessages = vi.fn();
    const service = new ChatArchiveExportService({
      listChats: vi.fn(),
      listMessages
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    await expect(service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxTimelineEntriesPerPart
    })).rejects.toThrow('Archive HTML entries per part must be a positive safe integer no greater than 2000.');
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('retains the explicit 20,000-primary-message synchronous ceiling for HTML sets', async () => {
    const listMessages = vi.fn();
    const service = new ChatArchiveExportService({
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({ messageCount: 20_001, bodyCharacterCount: 1 })),
      listMessages
    } as never, { canReadChat: vi.fn(async () => true) } as never);

    await expect(service.exportChatSet({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).rejects.toMatchObject({
      code: 'archive_export_message_limit_exceeded',
      totalMessageCount: 20_001,
      maxMessages: 20_000
    });
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('rejects unsafe render estimates before loading message rows', async () => {
    const listMessages = vi.fn();
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      measureMessages: vi.fn(async () => ({
        messageCount: 1,
        bodyCharacterCount: MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS
      })),
      listMessages
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    await expect(service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).rejects.toMatchObject({
      code: 'archive_export_render_limit_exceeded',
      statusCode: 413,
      messageCount: 1,
      maxEstimatedCharacters: MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS
    });
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('converts native string-length failures into a typed export error', async () => {
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('one')])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never,
      vi.fn(async () => {
        throw new RangeError('Invalid string length');
      })
    );

    await expect(service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'pdf'
    })).rejects.toBeInstanceOf(ChatArchiveExportRenderLimitError);
  });

  it('validates explicit render limits', () => {
    expect(() => assertChatArchiveExportRenderCharacters({
      filename: 'archive.html',
      mimeType: 'text/html',
      chatTitle: 'Archive',
      format: 'html',
      messageCount: 1,
      estimatedCharacters: 11,
      maxEstimatedCharacters: 10
    })).toThrow(ChatArchiveExportRenderLimitError);
  });

  it('exports the full retained chat as readable PDF by default', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => [{
        chatId: 'group@g.us',
        chatDisplayName: 'Launch Group',
        context: 'group',
        archivedMessageCount: 2,
        firstMessageAt: messageAt(0),
        lastMessageAt: messageAt(1),
        retired: true,
        communityDisplayName: 'Main Community'
      }]),
      listMessages: vi.fn(async (_input: unknown) => [message('one'), message('two')])
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const pdfRenderer = vi.fn(async (html: string) => Buffer.from(`%PDF-FAKE\n${html}`));
    const service = new ChatArchiveExportService(archive as never, access as never, pdfRenderer);

    const document = await service.exportChat({ actorWid: 'member@c.us', chatId: 'group@g.us' });

    expect(document).toMatchObject({
      filename: 'launch-group-archive.pdf',
      mimeType: 'application/pdf',
      messageCount: 2,
      messageTypeCounts: { chat: 2 },
      placeholderMessageTypeCounts: {},
      chatTitle: 'Launch Group',
      format: 'pdf'
    });
    expect(document.buffer.toString('utf8')).toContain('%PDF-FAKE');
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('<h1>Launch Group</h1>'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('Alice Display'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('background: #101b17'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('one'));
    expect(pdfRenderer).toHaveBeenCalledWith(expect.stringContaining('two'));
    expect(access.canReadChat).toHaveBeenCalledWith('member@c.us', 'group@g.us');
    expect(archive.listMessages.mock.calls[0]?.[0]).not.toHaveProperty('limit');
  });

  it('omits technical and incomplete rows from mixed exports and aligns summary counts', async () => {
    const structuredPoll = message('[poll]', {
      waMsgId: 'structured-poll',
      messageType: 'poll_creation',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Lunch?',
          options: [{ id: 'yes', name: 'Yes', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      },
      objectView: {
        kind: 'poll',
        question: 'Lunch?',
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: false,
        totalVoters: 0,
        options: [{ id: 'yes', name: 'Yes', ordinal: 1, voteCount: 0, voters: [] }]
      }
    });
    const archive = {
      listChats: vi.fn(async (_input: unknown) => []),
      listMessages: vi.fn(async (_input: unknown) => [
        message('hello', { waMsgId: 'visible-chat' }),
        message('[protocol]', { waMsgId: 'hidden-protocol', messageType: 'protocol' }),
        message('[message history bundle]', {
          waMsgId: 'hidden-history-bundle',
          messageType: 'message_history_bundle'
        }),
        message('[unknown]', { waMsgId: 'hidden-unknown', messageType: 'unknown' }),
        message('[album]', { waMsgId: 'hidden-album', messageType: 'album' }),
        message('[poll]', { waMsgId: 'hidden-poll', messageType: 'poll' }),
        message('[poll update]', { waMsgId: 'hidden-poll-update', messageType: 'poll_update' }),
        message('', { waMsgId: 'hidden-text', messageType: 'text' }),
        message('[location]', { waMsgId: 'hidden-location', messageType: 'location' }),
        message('This message was deleted', {
          waMsgId: 'visible-deletion',
          messageType: 'message_deleted'
        }),
        message('Disappearing messages were set to 7 days', {
          waMsgId: 'visible-disappearing',
          messageType: 'disappearing_messages'
        }),
        message('[pin]', { waMsgId: 'visible-pin', messageType: 'pin_in_chat' }),
        message('Where should we meet?', {
          waMsgId: 'visible-incomplete-poll',
          messageType: 'poll_creation',
          objectView: { kind: 'unsupported', detectedType: 'poll_creation' }
        }),
        structuredPoll
      ])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never,
      async (html) => Buffer.from(html)
    );

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json'
    });

    expect(document.messageCount).toBe(6);
    expect(document.messageTypeCounts).toEqual({
      chat: 1,
      message_deleted: 1,
      disappearing_messages: 1,
      pin_in_chat: 1,
      poll_creation: 2
    });
    expect(document.placeholderMessageTypeCounts).toEqual({});
    const exported = JSON.parse(document.buffer.toString('utf8')) as {
      messageCount: number;
      timelineEntryCount: number;
      messages: Array<{ id: string; direction: string }>;
    };
    expect(exported.messageCount).toBe(6);
    expect(exported.timelineEntryCount).toBe(6);
    expect(exported.messages.map((entry) => entry.id)).toHaveLength(6);
    expect(exported.messages.map((entry) => entry.id)).toEqual(expect.arrayContaining([
      'visible-chat',
      'visible-deletion',
      'visible-disappearing',
      'visible-pin',
      'visible-incomplete-poll',
      'structured-poll'
    ]));
    expect(exported.messages
      .filter((entry) => ['visible-deletion', 'visible-disappearing', 'visible-pin'].includes(entry.id))
      .map((entry) => entry.direction)).toEqual(['system', 'system', 'system']);
    expect(document.buffer.toString('utf8')).not.toContain('Unsupported WhatsApp object');
    expect(document.buffer.toString('utf8')).not.toContain('hidden-');
  });

  it('preserves literal bracketed user text instead of treating it as transport metadata', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => []),
      listMessages: vi.fn(async (_input: unknown) => [
        message('[text]', { waMsgId: 'literal-bracket-text', messageType: 'text' })
      ])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json'
    });

    expect(document.messageCount).toBe(1);
    expect(document.placeholderMessageTypeCounts).toEqual({});
    expect(document.buffer.toString('utf8')).toContain('[text]');
  });

  it('exports the full retained chat as readable HTML when requested', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => [{
        chatId: 'group@g.us',
        chatDisplayName: 'Launch Group',
        context: 'group',
        archivedMessageCount: 2,
        firstMessageAt: messageAt(0),
        lastMessageAt: messageAt(1),
        retired: true,
        communityDisplayName: 'Main Community'
      }]),
      listMessages: vi.fn(async (_input: unknown) => [message('one'), message('two')])
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    const document = await service.exportChat({ actorWid: 'member@c.us', chatId: 'group@g.us', format: 'html' });

    expect(document).toMatchObject({
      filename: 'launch-group-archive.html',
      mimeType: 'text/html; charset=utf-8',
      messageCount: 2,
      chatTitle: 'Launch Group',
      format: 'html'
    });
    expect(document.buffer.toString('utf8')).toContain('<h1>Launch Group</h1>');
    expect(document.buffer.toString('utf8')).toContain('Alice Display');
    expect(document.buffer.toString('utf8')).toContain('--incoming: #16231e');
    expect(document.buffer.toString('utf8')).not.toContain('alice-device@lid');
    expect(document.buffer.toString('utf8')).toContain('one');
    expect(document.buffer.toString('utf8')).toContain('two');
    expect(access.canReadChat).toHaveBeenCalledWith('member@c.us', 'group@g.us');
    expect(archive.listMessages.mock.calls[0]?.[0]).not.toHaveProperty('limit');
  });

  it('applies excerpt dates and format without adding stricter export authorization', async () => {
    const since = new Date('2026-06-01T00:00:00.000Z');
    const until = new Date('2026-06-02T00:00:00.000Z');
    const archive = {
      listChats: vi.fn(async (_input: unknown) => []),
      listMessages: vi.fn(async (_input: unknown) => [message('excerpt')])
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    const document = await service.exportChat({ actorWid: 'member@c.us', chatId: 'group@g.us', format: 'txt', since, until });

    expect(document.filename).toBe('group-g.us-archive.txt');
    expect(document.buffer.toString('utf8')).toContain('Since: 1 Jun 2026, 00:00 UTC');
    expect(document.buffer.toString('utf8')).toContain('Alice Display: excerpt');
    expect(archive.listMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'group@g.us', since, until }));
  });

  it('renders WhatsApp-style replies, readable mentions, reactions, and image captions', async () => {
    const archived = message('@10000000000028 porque a rocha tem este aspeto', {
      waMsgId: 'image-message',
      authorWid: 'sender@c.us',
      authorIdentity: {
        identityId: 'identity-sender',
        displayName: 'Bruno Lopes',
        wids: ['sender@c.us'],
        lids: ['100000000000001@lid'],
        aliases: ['sender@c.us', '100000000000001@lid']
      },
      mentions: [{
        wid: 'david@c.us',
        token: '@10000000000028',
        start: 0,
        length: 15,
        identity: {
          identityId: 'identity-david',
          displayName: 'Henrique Moura',
          wids: ['david@c.us'],
          lids: ['10000000000028@lid'],
          aliases: ['david@c.us', '10000000000028@lid']
        }
      }],
      replyTo: {
        messageId: 'question-message',
        authorWid: 'diogo@c.us',
        authorIdentity: {
          identityId: 'identity-diogo',
          displayName: 'Bruno Felicíssimo',
          wids: ['diogo@c.us'],
          lids: [],
          aliases: ['diogo@c.us']
        },
        messageType: 'chat',
        bodyText: 'Como é que é a rocha?',
        hasMedia: false
      },
      reactions: [{
        sourceMessageId: 'reaction-message',
        reactorWid: 'david@c.us',
        reactorIdentity: {
          identityId: 'identity-david',
          displayName: 'Henrique Moura',
          wids: ['david@c.us'],
          lids: ['10000000000028@lid'],
          aliases: ['david@c.us', '10000000000028@lid']
        },
        emoji: '👍',
        removed: false,
        timestamp: messageAt(1)
      }],
      messageType: 'image',
      hasMedia: true,
      media: [{
        id: 'media-image',
        filename: 'rocha.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 4,
        sha256: 'abcd',
        retentionClass: 'INDEFINITE',
        storedAt: messageAt(1),
        hasBinary: true
      }]
    });
    const legacyStickerReply = message('Isso explica tudo', {
      waMsgId: 'legacy-sticker-reply',
      replyTo: {
        messageId: 'sticker-message',
        authorWid: 'david@c.us',
        messageType: 'sticker',
        bodyText: '[sticker]',
        hasMedia: true
      }
    });
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Topo & Maré' }]),
      listMessages: vi.fn(async () => [archived, legacyStickerReply]),
      avatarDataUrlsForMessages: vi.fn(async () => new Map([
        ['identity-sender', 'data:image/jpeg;base64,c2VuZGVy'],
        ['identity-david', 'data:image/jpeg;base64,ZGF2aWQ=']
      ])),
      getMediaDownload: vi.fn(async () => ({
        media: archived.media?.[0],
        chatId: 'group@g.us',
        buffer: Buffer.from('rock')
      }))
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    expect(html).toContain('Bruno Felicíssimo');
    expect(html).toContain('Como é que é a rocha?');
    expect(html).toContain('title="Henrique Moura"');
    expect(html).toContain('Henrique Moura reacted to:');
    expect(html).toContain('class="reaction-event-lead"');
    expect(html).toContain('class="reaction-event-emoji">👍');
    expect(html).toContain('aria-label="Bruno Lopes profile picture"');
    expect(html).toContain('aria-label="Henrique Moura profile picture"');
    expect(html).toContain('data:image/jpeg;base64,');
    expect(html).toContain('porque a rocha tem este aspeto');
    expect(html).not.toContain('[reaction]');
    expect(html).not.toContain('[image] porque a rocha tem este aspeto image/jpeg');
    expect(html).not.toContain('10000000000028@lid');
    expect(html).not.toContain('100000000000001@lid');
    expect(html).toContain('Attachment · Sticker');
    expect(html).not.toContain('[sticker]');
    expect(html).not.toContain('sha256:abcd');
    expect(html).not.toContain('retention:INDEFINITE');
  });

  it('renders a poll snapshot on the original message and every vote change as a timeline event', async () => {
    const poll = message('Where should we meet?', {
      waMsgId: 'poll-1',
      messageType: 'poll_creation',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Where should we meet?',
          options: [
            { id: 'beach', name: 'Beach', ordinal: 1 },
            { id: 'park', name: 'Park', ordinal: 2 }
          ],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      },
      objectStateEvents: [
        {
          id: 'vote-row-1',
          sourceWaMsgId: 'vote-1',
          targetWaMsgId: 'poll-1',
          eventKind: 'POLL_VOTE',
          actorWid: 'bob@c.us',
          actorIdentity: {
            identityId: 'identity-bob',
            displayName: 'Bob',
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          },
          payload: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'beach', name: 'Beach', ordinal: 1 }] },
          occurredAt: new Date('2026-06-01T10:01:00.000Z'),
          removed: false
        },
        {
          id: 'vote-row-2',
          sourceWaMsgId: 'vote-2',
          targetWaMsgId: 'poll-1',
          eventKind: 'POLL_VOTE',
          actorWid: 'bob@c.us',
          actorIdentity: {
            identityId: 'identity-bob',
            displayName: 'Bob',
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          },
          payload: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'park', name: 'Park', ordinal: 2 }] },
          occurredAt: new Date('2026-06-01T10:02:00.000Z'),
          removed: false
        },
        {
          id: 'vote-row-3',
          sourceWaMsgId: 'vote-3',
          targetWaMsgId: 'poll-1',
          eventKind: 'POLL_VOTE',
          actorWid: 'bob@c.us',
          actorIdentity: {
            identityId: 'identity-bob',
            displayName: 'Bob',
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          },
          payload: { version: 1, kind: 'poll_vote', selectedOptions: [] },
          occurredAt: new Date('2026-06-01T10:03:00.000Z'),
          removed: true
        }
      ],
      pollState: {
        votes: [],
        options: [
          { id: 'beach', name: 'Beach', ordinal: 1, voteCount: 0, voterWids: [] },
          { id: 'park', name: 'Park', ordinal: 2, voteCount: 0, voterWids: [] }
        ],
        totalVoters: 0,
        asOf: new Date('2026-06-01T10:04:00.000Z')
      },
      objectView: {
        kind: 'poll',
        question: 'Where should we meet?',
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: false,
        totalVoters: 0,
        asOf: '2026-06-01T10:04:00.000Z',
        options: [
          { id: 'beach', name: 'Beach', ordinal: 1, voteCount: 0, voters: [] },
          { id: 'park', name: 'Park', ordinal: 2, voteCount: 0, voters: [] }
        ]
      }
    });
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [poll])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');
    const json = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json'
    })).buffer.toString('utf8');
    const text = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'txt'
    })).buffer.toString('utf8');

    expect(occurrences(html, 'Poll · Where should we meet?')).toBe(4);
    expect(html).toContain('Beach</span><strong>0</strong>');
    expect(occurrences(html, 'Beach</span><strong>0</strong>')).toBe(4);
    expect(html).toContain('Bob voted in:');
    expect(html).toContain('Bob changed his vote in:');
    expect(html).toContain('Bob removed his vote from:');
    expect(html).toContain('with:');
    expect(text).toContain('Poll snapshot: 0 voters');
    expect(text).toContain('*Bob voted in:*\n  > Alice Display: Where should we meet?\n  > Poll snapshot: 0 voters\n  > 1. Beach — 0 votes\n  > 2. Park — 0 votes\n  with:\n  Beach');
    expect(text).toContain('*Bob changed his vote in:*\n  > Alice Display: Where should we meet?\n  > Poll snapshot: 0 voters\n  > 1. Beach — 0 votes\n  > 2. Park — 0 votes\n  to:\n  Park');
    expect(text).toContain('*Bob removed his vote from:*\n  > Alice Display: Where should we meet?\n  > Poll snapshot: 0 voters');
    expect(text).not.toContain('No selection');
    expect(json).toContain('"kind": "poll"');
    expect(json).toContain('"sourceWaMsgId": "vote-1"');
  });

  it('renders an edit card with the previous message quoted before the edited text', async () => {
    const edited = message('after edit', {
      waMsgId: 'edited-message-1',
      objectStateEvents: [{
        id: 'edit-row-1',
        sourceWaMsgId: 'edit-source-1',
        targetWaMsgId: 'edited-message-1',
        eventKind: 'MESSAGE_EDIT',
        actorWid: 'alice@c.us',
        actorIdentity: {
          identityId: 'identity-alice',
          displayName: 'Alice Display',
          wids: ['alice@c.us'],
          lids: [],
          aliases: ['alice@c.us']
        },
        payload: {
          version: 1,
          kind: 'message_edit',
          before: { bodyText: 'before edit', messageType: 'chat', hasMedia: false },
          after: { bodyText: 'after edit', messageType: 'chat', hasMedia: false }
        },
        occurredAt: new Date('2026-06-01T10:02:00.000Z'),
        removed: false
      }]
    });
    const service = new ChatArchiveExportService(
      {
        listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
        listMessages: vi.fn(async () => [edited])
      } as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');
    const text = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'txt'
    })).buffer.toString('utf8');

    expect(html).toContain('Alice Display edited:');
    expect(html).toContain('<div class="quote-text">before edit</div>');
    expect(html).toContain('<div class="object-event-transition">to:</div>');
    expect(html).toContain('<div class="object-event-value">after edit</div>');
    expect(text).toContain('*Alice Display edited:*\n  > Alice Display: before edit\n  to:\n  after edit');
  });

  it('pseudonymizes hidden poll event identifiers in JSON exports', async () => {
    const serializedSource = 'false_group@g.us_vote_alice@c.us';
    const poll = message('Private vote', {
      waMsgId: 'poll-private',
      authorWid: 'bot@c.us',
      authorIdentity: {
        identityId: 'identity-bot',
        displayName: 'Bot',
        wids: ['bot@c.us'],
        lids: [],
        aliases: ['bot@c.us']
      },
      fromMe: true,
      messageType: 'poll_creation',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Private vote',
          options: [{ id: 'yes', name: 'Yes', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: false,
          hideParticipantName: true
        }
      },
      objectStateEvents: [{
        id: 'vote-row-alice',
        sourceWaMsgId: serializedSource,
        targetWaMsgId: 'poll-private',
        eventKind: 'POLL_VOTE',
        actorWid: 'alice@c.us',
        actorIdentity: {
          identityId: 'identity-alice',
          displayName: 'Alice',
          wids: ['alice@c.us'],
          lids: [],
          aliases: ['alice@c.us']
        },
        payload: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'yes', name: 'Yes', ordinal: 1 }] },
        occurredAt: new Date('2026-06-01T10:01:00.000Z'),
        removed: false
      }],
      objectView: {
        kind: 'poll',
        question: 'Private vote',
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: true,
        totalVoters: 1,
        options: [{ id: 'yes', name: 'Yes', ordinal: 1, voteCount: 1, voters: [] }]
      }
    });
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [poll])
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const json = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'json'
    })).buffer.toString('utf8');

    expect(json).toMatch(/"id": "anonymous:[a-f0-9]{64}"/);
    expect(json).toMatch(/"sourceWaMsgId": "anonymous:[a-f0-9]{64}"/);
    expect(json.toLowerCase()).not.toContain('alice');
    expect(json).not.toContain(serializedSource);
  });

  it('embeds retained media without exposing storage metadata in the visual archive', async () => {
    const archive = {
      listChats: vi.fn(async (_input: unknown) => [{
        chatId: 'group@g.us',
        chatDisplayName: 'Launch Group',
        context: 'group',
        archivedMessageCount: 1,
        firstMessageAt: messageAt(0),
        lastMessageAt: messageAt(0),
        retired: false
      }]),
      listMessages: vi.fn(async (_input: unknown) => [message('photo', {
        messageType: 'image',
        hasMedia: true,
        media: [{
          id: 'media-1',
          filename: 'false_group@g.us_message.bin',
          mimeType: 'image/jpeg',
          sizeBytes: 1024,
          sha256: 'abc123',
          retentionClass: 'INDEFINITE',
          storedAt: messageAt(0),
          hasBinary: true
        }, {
          id: 'media-2',
          filename: 'voice.ogg',
          mimeType: 'audio/ogg',
          sizeBytes: 8,
          sha256: 'def456',
          retentionClass: 'INDEFINITE',
          storedAt: messageAt(0),
          hasBinary: true
        }, {
          id: 'media-3',
          filename: 'missing.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 2048,
          sha256: 'ghi789',
          retentionClass: 'METADATA_ONLY',
          storedAt: messageAt(0),
          hasBinary: false
        }]
      })]),
      getMediaDownload: vi.fn(async (mediaId: string) => {
        if (mediaId === 'media-1') {
          return {
            media: {
              id: 'media-1',
              filename: 'false_group@g.us_message.bin',
              mimeType: 'image/jpeg',
              sizeBytes: 1024,
              sha256: 'abc123',
              retentionClass: 'INDEFINITE',
              storedAt: messageAt(0),
              hasBinary: true
            },
            chatId: 'group@g.us',
            buffer: Buffer.from('photo')
          };
        }
        if (mediaId === 'media-2') {
          return {
            media: {
              id: 'media-2',
              filename: 'voice.ogg',
              mimeType: 'audio/ogg',
              sizeBytes: 8,
              sha256: 'def456',
              retentionClass: 'INDEFINITE',
              storedAt: messageAt(0),
              hasBinary: true
            },
            chatId: 'group@g.us',
            buffer: Buffer.from('voice')
          };
        }
        return null;
      })
    };
    const access = { canReadChat: vi.fn(async () => true) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    const document = await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    });

    const html = document.buffer.toString('utf8');
    expect(document.filename).toBe('launch-group-archive.html');
    expect(document.mimeType).toBe('text/html; charset=utf-8');
    expect(html).toContain('Media (3)');
    expect(html).toContain('src="data:image/jpeg;base64,cGhvdG8="');
    expect(html).toContain('alt="Image"');
    expect(html).toContain('<audio controls preload="none" src="data:audio/ogg;base64,dm9pY2U=">');
    expect(html).toContain('Attachment not retained');
    expect(html).not.toContain('false_group@g.us_message.bin');
    expect(html).not.toContain('image/jpeg, 1.0 KiB');
    expect(html).not.toContain('sha256:');
    expect(html).not.toContain('retention:');
    expect(html).not.toContain('metadata only');
    expect(html).not.toContain('/api/v1/chat/archive/media/media-1/download');
  });

  it('links retained HTML media without reading binaries and escapes every lazy media URL', async () => {
    const retainedMedia = [{
      id: 'linked-image',
      filename: 'picture.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 5,
      sha256: 'image-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }, {
      id: 'linked-video',
      filename: 'movie.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 5,
      sha256: 'video-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }, {
      id: 'linked-audio',
      filename: 'voice.ogg',
      mimeType: 'audio/ogg',
      sizeBytes: 5,
      sha256: 'audio-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }, {
      id: 'linked-document',
      filename: 'notes.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 5,
      sha256: 'document-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }, {
      id: 'linked-svg',
      filename: 'vector.svg',
      mimeType: 'image/svg+xml',
      sizeBytes: 5,
      sha256: 'svg-hash',
      retentionClass: 'INDEFINITE',
      storedAt: messageAt(0),
      hasBinary: true
    }];
    const getMediaDownload = vi.fn();
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('linked attachments', {
        messageType: 'document',
        hasMedia: true,
        media: retainedMedia
      })]),
      getMediaDownload
    };
    const linkedMediaUrlForId = vi.fn((mediaId: string) =>
      `/archive-media/${mediaId}?runtime=a&note="<linked>"`
    );
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      linkedMediaUrlForId
    })).buffer.toString('utf8');

    expect(getMediaDownload).not.toHaveBeenCalled();
    expect(linkedMediaUrlForId.mock.calls.map((call) => call[0])).toEqual([
      'linked-image',
      'linked-video',
      'linked-audio',
      'linked-document',
      'linked-svg'
    ]);
    const linkedUrls = retainedMedia.map((media) =>
      `/archive-media/${media.id}?runtime=a&amp;note=&quot;&lt;linked&gt;&quot;`
    );
    expect(html).toContain(`<img data-archive-enlarge="image" loading="lazy" decoding="async" src="${linkedUrls[0]}" alt="picture.jpg">`);
    expect(html).toContain(`<video controls preload="none" src="${linkedUrls[1]}"></video>`);
    expect(html).toContain(`<audio controls preload="none" src="${linkedUrls[2]}"></audio>`);
    expect(html).toContain(`<a href="${linkedUrls[3]}" download="notes.pdf">Download notes.pdf</a>`);
    expect(html).toContain(`<a href="${linkedUrls[4]}" download="vector.svg">Download vector.svg</a>`);
    expect(html).not.toContain(`<img loading="lazy" decoding="async" src="${linkedUrls[4]}"`);
    for (const linkedUrl of linkedUrls) {
      expect(occurrences(html, linkedUrl)).toBe(1);
    }
  });

  it('budgets portable HTML media before reads, favors non-video media, and embeds accepted payloads once', async () => {
    const video = retainedMedia('budget-video', 'clip.mp4', 'video/mp4', 4);
    const document = retainedMedia('budget-document', 'notes.pdf', 'application/pdf', 2);
    const audio = retainedMedia('budget-audio', 'voice.ogg', 'audio/ogg', 2);
    const image = retainedMedia('budget-image', 'photo.jpg', 'image/jpeg', 3);
    const oversizedImage = retainedMedia('known-oversized', 'huge.jpg', 'image/jpeg', 20);
    const unknownSizeImage = { ...retainedMedia('unknown-size', 'unknown.jpg', 'image/jpeg', 1), sizeBytes: null };
    const downloads = new Map([
      [image.id, Buffer.from('img')],
      [audio.id, Buffer.from('au')],
      [document.id, Buffer.from('do')],
      [video.id, Buffer.from('vid!')],
      [oversizedImage.id, Buffer.from('an oversized image')],
      [unknownSizeImage.id, Buffer.from('unknown size image')]
    ]);
    const mediaById = new Map([video, document, audio, image, oversizedImage, unknownSizeImage].map((media) => [media.id, media]));
    const getMediaDownload = vi.fn(async (mediaId: string) => ({
      media: mediaById.get(mediaId),
      chatId: 'group@g.us',
      buffer: downloads.get(mediaId)
    }));
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [message('portable attachments', {
        messageType: 'document',
        hasMedia: true,
        // Video comes first to prove selection is based on media priority, not transcript order.
        media: [video, document, audio, image, oversizedImage, unknownSizeImage]
      })]),
      getMediaDownload
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html',
      maxEmbeddedMediaBytes: 7
    })).buffer.toString('utf8');

    expect(getMediaDownload.mock.calls.map((call) => call[0])).toEqual([
      'budget-image',
      'budget-audio',
      'budget-document'
    ]);
    const acceptedDataUrls = [
      'data:image/jpeg;base64,aW1n',
      'data:audio/ogg;base64,YXU=',
      'data:application/pdf;base64,ZG8='
    ];
    for (const dataUrl of acceptedDataUrls) {
      expect(occurrences(html, dataUrl)).toBe(1);
    }
    expect(occurrences(html, 'Attachment retained; omitted from this export to keep it a manageable size.')).toBe(3);
    expect(html).not.toContain('Attachment not retained.');
    expect(occurrences(html, 'class="media-conversation-link"')).toBe(6);
    expect(html).toContain('<div>photo.jpg</div>');
    expect(html).toContain('<div>voice.ogg</div>');
  });

  it('deduplicates repeated avatar payloads while retaining accessible profile-picture labels', async () => {
    const repeatedAvatar = 'data:image/jpeg;base64,c2FtZS1hdmF0YXI=';
    const archive = {
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
      listMessages: vi.fn(async () => [
        message('one'),
        message('two', {
          authorWid: 'bob@c.us',
          authorIdentity: {
            identityId: 'identity-bob',
            displayName: 'Bob & Co',
            wids: ['bob@c.us'],
            lids: [],
            aliases: ['bob@c.us']
          }
        })
      ]),
      avatarDataUrlsForMessages: vi.fn(async () => new Map([
        ['identity-alice', repeatedAvatar],
        ['identity-bob', repeatedAvatar]
      ]))
    };
    const service = new ChatArchiveExportService(
      archive as never,
      { canReadChat: vi.fn(async () => true) } as never
    );

    const html = (await service.exportChat({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    })).buffer.toString('utf8');

    expect(occurrences(html, repeatedAvatar)).toBe(1);
    expect(html).toContain('role="img" aria-label="Alice Display profile picture"');
    expect(html).toContain('role="img" aria-label="Bob &amp; Co profile picture"');
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid embedded-media budget %s',
    async (maxEmbeddedMediaBytes) => {
      const archive = {
        listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]),
        listMessages: vi.fn(async () => [message('one')]),
        getMediaDownload: vi.fn()
      };
      const service = new ChatArchiveExportService(
        archive as never,
        { canReadChat: vi.fn(async () => true) } as never
      );

      await expect(service.exportChat({
        actorWid: 'member@c.us',
        chatId: 'group@g.us',
        format: 'html',
        maxEmbeddedMediaBytes
      })).rejects.toThrow('Archive embedded-media maximum size must be a non-negative safe integer.');
      expect(archive.getMediaDownload).not.toHaveBeenCalled();
    }
  );

  it('rejects unreadable chats before rendering export content', async () => {
    const archive = {
      listChats: vi.fn(),
      listMessages: vi.fn()
    };
    const access = { canReadChat: vi.fn(async () => false) };
    const service = new ChatArchiveExportService(archive as never, access as never);

    await expect(service.exportChat({ actorWid: 'member@c.us', chatId: 'secret@g.us' }))
      .rejects.toThrow('You do not have access to that archived chat.');
    expect(archive.listMessages).not.toHaveBeenCalled();
  });
});

function message(bodyText: string, overrides: Partial<ChatArchiveSearchResult> = {}): ChatArchiveSearchResult {
  return {
    searchDocumentId: `search-${bodyText}`,
    waMessageId: `row-${bodyText}`,
    waMsgId: `msg-${bodyText}`,
    chatId: 'group@g.us',
    chatDisplayName: 'Launch Group',
    groupId: 'group-1',
    authorWid: 'alice@c.us',
    authorIdentity: {
      identityId: 'identity-alice',
      displayName: 'Alice Display',
      wids: ['alice@c.us'],
      lids: ['alice-device@lid'],
      aliases: ['alice@c.us', 'alice-device@lid']
    },
    fromMe: false,
    timestamp: messageAt(bodyText === 'one' ? 0 : 1),
    messageType: 'chat',
    bodyText,
    mentions: [],
    reactions: [],
    objectStateEvents: [],
    hasMedia: false,
    ...overrides
  };
}

function messageAt(index: number): Date {
  return new Date(`2026-06-01T10:0${index}:00.000Z`);
}

function retainedMedia(
  id: string,
  filename: string,
  mimeType: string,
  sizeBytes: number
): NonNullable<ChatArchiveSearchResult['media']>[number] {
  return {
    id,
    filename,
    mimeType,
    sizeBytes,
    sha256: `${id}-hash`,
    retentionClass: 'INDEFINITE',
    storedAt: messageAt(0),
    hasBinary: true
  };
}

function occurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

function assertStaticHtmlStartingPointControls(html: string): void {
  assertHashedArchiveEnhancement(html);
  const inputTags = html.match(/<input\b[^>]*>/gi) ?? [];
  const radios = inputTags.filter((tag) => htmlAttribute(tag, 'type')?.toLowerCase() === 'radio');
  const newest = radios.find((tag) => htmlInputAccessibleText(html, tag).includes('newest'));
  const oldest = radios.find((tag) => htmlInputAccessibleText(html, tag).includes('oldest'));

  expect(htmlText(html)).toMatch(/\bMessage order\b/i);
  expect(htmlText(html)).toMatch(/\bNewest first\b/i);
  expect(htmlText(html)).toMatch(/\bOldest first\b/i);
  expect(newest, 'Expected a radio control named or labelled "Newest messages".').toBeDefined();
  expect(oldest, 'Expected a radio control named or labelled "Oldest messages".').toBeDefined();
  expect(htmlAttribute(newest!, 'name')).toBeTruthy();
  expect(htmlAttribute(oldest!, 'name')).toBe(htmlAttribute(newest!, 'name'));
  expect(newest).toMatch(/\schecked(?:\s*=\s*(?:"checked"|'checked'|checked))?(?=[\s>])/i);
  expect(oldest).not.toMatch(/\schecked(?:\s*=\s*(?:"checked"|'checked'|checked))?(?=[\s>])/i);
}

function assertHashedArchiveEnhancement(html: string): void {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  expect(scriptMatch, 'Expected one static archive enhancement script.').not.toBeNull();
  expect(occurrences(html, '<script>')).toBe(1);
  const script = scriptMatch![1]!;
  const digest = createHash('sha256').update(script, 'utf8').digest('base64');
  expect(html).toContain(`script-src 'sha256-${digest}'`);
  expect(html).toContain("script-src-attr 'none'");
  expect(html).toContain("connect-src 'none'");
  expect(script).not.toMatch(/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|eval|Function|innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage)\b/);
}

function htmlInputAccessibleText(html: string, inputTag: string): string {
  const parts = [
    htmlAttribute(inputTag, 'id'),
    htmlAttribute(inputTag, 'name'),
    htmlAttribute(inputTag, 'value'),
    htmlAttribute(inputTag, 'aria-label')
  ];
  const inputId = htmlAttribute(inputTag, 'id');
  if (inputId) {
    const escapedId = escapeRegExp(inputId);
    const explicitLabel = html.match(new RegExp(
      `<label\\b[^>]*\\bfor=(?:"${escapedId}"|'${escapedId}')[^>]*>([\\s\\S]*?)<\\/label>`,
      'i'
    ));
    parts.push(explicitLabel?.[1]);
  }
  for (const label of html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)) {
    if (label[1]?.includes(inputTag)) {
      parts.push(label[1]);
    }
  }
  return htmlText(parts.filter(Boolean).join(' ')).toLowerCase();
}

function htmlAttribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(
    `\\b${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i'
  ));
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function htmlText(html: string): string {
  return html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function range(start: number, end: number, step = 1): number[] {
  const values: number[] = [];
  if (step === 0 || (start < end && step < 0) || (start > end && step > 0)) {
    throw new Error('Invalid numeric range.');
  }
  for (let value = start; step > 0 ? value <= end : value >= end; value += step) {
    values.push(value);
  }
  return values;
}

async function withArchiveHtmlPage<T>(html: string, run: (page: Page) => Promise<T>): Promise<T> {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    ...(process.env.PUPPETEER_EXECUTABLE_PATH
      ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH }
      : {})
  });
  try {
    const page = await browser.newPage();
    await loadArchiveHtml(page, html);
    return await run(page);
  } finally {
    await browser.close();
  }
}

async function loadArchiveHtml(page: Page, html: string): Promise<void> {
  await page.goto('about:blank');
  await page.setContent(html, { waitUntil: 'domcontentloaded' });
}

async function selectArchiveStartingPoint(page: Page, start: 'newest' | 'oldest'): Promise<void> {
  const selected = await page.evaluate((requestedStart) => {
    const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    const input = inputs.find((candidate) => {
      const labels = Array.from(candidate.labels ?? []).map((label) => label.textContent ?? '').join(' ');
      const text = [
        candidate.id,
        candidate.name,
        candidate.value,
        candidate.getAttribute('aria-label') ?? '',
        labels
      ].join(' ').toLowerCase();
      return text.includes(requestedStart);
    });
    if (!input) {
      return false;
    }
    input.click();
    return input.checked;
  }, start);
  expect(selected, `Expected to select the archive's ${start} starting point.`).toBe(true);
}

async function clickVisibleArchiveLink(page: Page, accessibleName: string): Promise<void> {
  const clicked = await page.evaluate((requestedName) => {
    const isVisible = (element: Element) => element.getClientRects().length > 0
      && getComputedStyle(element).visibility !== 'hidden';
    const needle = requestedName.toLowerCase();
    const link = Array.from(document.querySelectorAll<HTMLAnchorElement>('a')).find((candidate) => {
      const text = `${candidate.getAttribute('aria-label') ?? ''} ${candidate.textContent ?? ''}`.toLowerCase();
      return isVisible(candidate) && text.includes(needle);
    });
    if (!link) {
      return false;
    }
    link.click();
    return true;
  }, accessibleName);
  expect(clicked, `Expected a visible archive link matching "${accessibleName}".`).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function currentArchivePageEdge(page: Page): Promise<'top' | 'bottom' | 'neither'> {
  return page.evaluate(() => {
    const current = Array.from(document.querySelectorAll<HTMLElement>('.archive-message-page'))
      .find((candidate) => candidate.getClientRects().length > 0);
    if (!current) return 'neither';
    const bounds = current.getBoundingClientRect();
    const header = document.querySelector<HTMLElement>('header');
    const headerBottom = header && ['sticky', 'fixed'].includes(getComputedStyle(header).position) ? header.getBoundingClientRect().bottom : 0;
    const topDistance = Math.abs(bounds.top - headerBottom - 8);
    const bottomDistance = Math.abs(window.innerHeight - bounds.bottom);
    if (topDistance <= 48) return 'top';
    if (bottomDistance <= 48) return 'bottom';
    return 'neither';
  });
}

async function currentArchivePanelEdge(page: Page): Promise<'top' | 'bottom' | 'neither'> {
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('#messages-panel');
    if (!panel) return 'neither';
    const bounds = panel.getBoundingClientRect();
    const topDistance = Math.abs(bounds.top);
    const bottomDistance = Math.abs(window.innerHeight - bounds.bottom);
    if (topDistance <= 48) return 'top';
    if (bottomDistance <= 48) return 'bottom';
    return 'neither';
  });
}

async function focusedArchiveMessageText(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const entry = document.activeElement?.closest<HTMLElement>('.archive-timeline-entry');
    return entry?.querySelector<HTMLElement>('.body')?.textContent?.trim() ?? null;
  });
}

async function visibleArchiveMessageTexts(page: Page, prefix: string): Promise<string[]> {
  return page.evaluate((messagePrefix) => Array.from(document.querySelectorAll<HTMLElement>('.body'))
    .filter((element) => element.textContent?.trim().startsWith(messagePrefix) && element.getClientRects().length > 0)
    .map((element) => {
      const row = element.closest<HTMLElement>('.message-row') ?? element;
      const bounds = row.getBoundingClientRect();
      return {
        text: element.textContent?.trim() ?? '',
        top: bounds.top,
        left: bounds.left
      };
    })
    .sort((left, right) => left.top - right.top || left.left - right.left)
    .map((entry) => entry.text), prefix);
}

async function visibleArchiveLinkTexts(page: Page, accessibleName: string): Promise<string[]> {
  return page.evaluate((requestedName) => {
    const needle = requestedName.toLowerCase();
    return Array.from(document.querySelectorAll<HTMLAnchorElement>('a'))
      .filter((link) => link.getClientRects().length > 0)
      .filter((link) => `${link.getAttribute('aria-label') ?? ''} ${link.textContent ?? ''}`.toLowerCase().includes(needle))
      .map((link) => link.textContent?.trim() ?? '');
  }, accessibleName);
}

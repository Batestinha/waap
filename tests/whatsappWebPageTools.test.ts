import type { Page } from 'puppeteer';
import { afterEach, expect, it, vi } from 'vitest';
import { openWhatsAppWebChat } from '../src/platform/operatorConsole/whatsappWebPageTools';

const requestedId = '12345@g.us';

function viewer(modelId = requestedId, contactAddress?: string) {
  const model = { id: { _serialized: modelId }, formattedTitle: 'Fixture group' };
  const header = { textContent: 'Previous group' };
  const open = vi.fn(() => {
    header.textContent = model.formattedTitle;
    return new Promise(() => {});
  });
  const showInfo = vi.fn();
  const showSearch = vi.fn();
  const find = vi.fn();
  const modules = {
    WAWebWidFactory: { createWid: (id: string) => ({ _serialized: id }) },
    WAWebCollections: { Chat: { get: () => model } },
    WAWebApiContact: { getCurrentLid: () => contactAddress ? { _serialized: contactAddress } : undefined },
    WAWebFindChatAction: { findOrCreateLatestChat: find },
    WAWebCmd: { Cmd: { openChatBottom: open, openDrawerMid: showInfo, chatSearch: showSearch } }
  };
  vi.stubGlobal('window', { require: (name: keyof typeof modules) => modules[name] });
  vi.stubGlobal('document', { body: {}, querySelector: () => header });
  vi.stubGlobal('MutationObserver', class {
    observe() {}
    disconnect() {}
  });
  const dispose = vi.fn(async () => {});
  const waitForSelector = vi.fn(async () => ({}));
  const page = {
    async evaluateHandle<T>(inspect: (id: string) => Promise<T>, id: string) {
      const handle = await inspect(id);
      return { evaluate: async (run: (view: T, panel?: string) => unknown, panel?: string) => run(handle, panel), dispose };
    },
    waitForSelector
  } as unknown as Page;
  return { page, model, open, showInfo, showSearch, find, dispose, waitForSelector };
}

afterEach(() => vi.unstubAllGlobals());

it('opens and verifies group information when WhatsApp is still waiting for chat history', async () => {
  const view = viewer();
  await openWhatsAppWebChat(view.page, requestedId, 'info', () => {});
  expect(view.open).toHaveBeenCalledWith({ chat: view.model });
  expect(view.showInfo).toHaveBeenCalledWith(view.model);
  expect(view.waitForSelector).toHaveBeenCalledWith('[data-testid="chat-info-drawer"]', { visible: true, timeout: 4_000 });
  expect(view.find).not.toHaveBeenCalled();
  expect(view.dispose).toHaveBeenCalledOnce();
});

it('does not open a different chat returned by the browser', async () => {
  const view = viewer('99999@g.us');
  await expect(openWhatsAppWebChat(view.page, requestedId, 'info', () => {})).rejects.toThrow('could not find the requested chat');
  expect(view.open).not.toHaveBeenCalled();
  expect(view.showInfo).not.toHaveBeenCalled();
});

it('opens a phone shortcut whose native conversation uses the verified linked identifier', async () => {
  const view = viewer('12345@lid', '12345@lid');
  await openWhatsAppWebChat(view.page, '12345@s.whatsapp.net', 'chat', () => {});
  expect(view.open).toHaveBeenCalledWith({ chat: view.model });
  expect(view.find).not.toHaveBeenCalled();
});

it('does not invoke the next native command after control is revoked', async () => {
  const view = viewer();
  const check = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('Control revoked'); });
  await expect(openWhatsAppWebChat(view.page, requestedId, 'search', check)).rejects.toThrow('Control revoked');
  expect(view.showSearch).not.toHaveBeenCalled();
  expect(view.dispose).toHaveBeenCalledOnce();
});

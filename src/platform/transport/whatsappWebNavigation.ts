import type { Page } from 'puppeteer';

/** These are the public interface controller and helpers shipped by the pinned client. */
export async function openWhatsAppWebChat(
  page: Page,
  chatId: string,
  panel: 'chat' | 'info' | 'search',
  check: () => void
): Promise<void> {
  const hasHelpers = await page.evaluate(() => {
    const helpers = (window as unknown as { WWebJS?: { getChat?: unknown } }).WWebJS;
    return typeof helpers?.getChat === 'function';
  });
  check();
  if (!hasHelpers) {
    const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils') as { LoadUtils: () => void };
    await page.evaluate(LoadUtils);
    check();
  }
  const InterfaceController = require('whatsapp-web.js/src/util/InterfaceController') as new (options: { pupPage: Page }) => {
    openChatWindow(chatId: string): Promise<unknown>;
    openChatDrawer(chatId: string): Promise<unknown>;
    openChatSearch(chatId: string): Promise<unknown>;
  };
  const id = chatId.replace(/@s\.whatsapp\.net$/, '@c.us');
  const controller = new InterfaceController({ pupPage: page });
  await controller.openChatWindow(id);
  check();
  if (panel === 'info') await controller.openChatDrawer(id);
  if (panel === 'search') await controller.openChatSearch(id);
  check();
}

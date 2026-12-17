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

export async function copyClipboardImage(page: Page, authorize: () => void) {
  const encoded = await page.evaluate(async () => {
    if (location.origin !== 'https://web.whatsapp.com') throw new Error('Clipboard unavailable.');
    const items = await navigator.clipboard.read();
    const item = items.find(entry => entry.types.includes('image/png'));
    if (!item) throw new Error('Copy an image in WhatsApp first.');
    const blob = await item.getType('image/png');
    if (blob.size > 8 * 1024 * 1024) throw new Error('This image exceeds the clipboard limit.');
    return new Promise<string>((resolve, reject) => {
      const read = new FileReader();
      read.onload = () => resolve(String(read.result).split(',')[1] ?? '');
      read.onerror = () => reject(new Error('Image clipboard unavailable.'));
      read.readAsDataURL(blob);
    });
  });
  authorize();
  return Buffer.from(encoded, 'base64');
}

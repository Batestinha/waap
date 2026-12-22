import type { Page } from 'puppeteer';
import { control } from '../webCompatibility/panelControls';

const INFO_DRAWER = '[data-testid="chat-info-drawer"]';
const SEARCH_DRAWER = '[data-wabp-part="drawer"]:has(header):has(input[role="textbox"])';

const contactPanelControls = {
  media: { testId: 'media-gallery', labels: [] },
  starred: { testId: 'block-starred-messages', labels: [] },
  privacy: { testId: 'block-advanced-chat-privacy', labels: ['Advanced chat privacy', 'Restricted chat', 'Privacidade avançada da conversa', 'Privacidad avanzada del chat'] },
  security: { testId: 'block-encryption', labels: ['Encryption', 'Encriptação', 'Criptografia', 'Cifrado'] },
  report: { testId: 'block-report', labels: ['Report', 'Report business', 'Denunciar'] },
  lock: { testId: 'block-chat-lock', labels: ['Chat lock', 'Bloqueio da conversa', 'Bloqueo del chat'] }
} as const;

/** Locate the requested Contact info row without activating its native action. */
export async function revealWhatsAppWebContactControl(
  page: Page, panel: keyof typeof contactPanelControls, check: () => void
): Promise<boolean> {
  const { testId, labels } = contactPanelControls[panel];
  const handle = await page.waitForFunction((drawer, testId, labels, report) => {
    const root = document.querySelector(drawer);
    if (!root) return false;
    const stable = root.querySelector('[data-testid="' + testId + '"]');
    if (stable?.getClientRects().length && getComputedStyle(stable).visibility === 'visible') return stable;
    if (!labels.length) return false;
    const chatTitle = report ? document.querySelector('#main header [data-testid="conversation-info-header-chat-title"]')?.textContent?.trim() : undefined;
    for (const node of Array.from(root.querySelectorAll('button, [role="button"], [role="menuitem"]'))) {
      if (!node.getClientRects().length || getComputedStyle(node).visibility !== 'visible') continue;
      const candidates = [node.getAttribute('aria-label'), ...Array.from(node.querySelectorAll('span'), span =>
        span.children.length ? null : span.textContent)];
      if (candidates.some(value => labels.some(label => value?.trim() === label ||
          (chatTitle && value?.trim() === label + ' ' + chatTitle)))) return node;
    }
    return false;
  }, { timeout: 1_500 }, INFO_DRAWER, testId, labels, panel === 'report').catch(() => null);
  if (!handle) return false;
  try {
    check();
    const element = handle.asElement();
    if (!element) return false;
    await element.evaluate(node => {
      if (node instanceof Element) node.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    check();
    return true;
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}

/** Resolve the exact native chat, then use its visible conversation controls. */
export async function openWhatsAppWebChat(
  page: Page,
  chatId: string,
  panel: 'chat' | 'info' | 'search',
  check: () => void
): Promise<void> {
  const id = chatId.replace(/@s\.whatsapp\.net$/, '@c.us');
  const target = await page.evaluateHandle(async (id) => {
    type Chat = { id: { _serialized: string }; formattedTitle?: string };
    type Wid = { _serialized: string };
    type Modules = {
      WAWebWidFactory: { createWid(id: string): Wid };
      WAWebCollections: { Chat: { get(wid: Wid): Chat | undefined } };
      WAWebApiContact: { getCurrentLid(wid: Wid): Wid | undefined; getPhoneNumber(wid: Wid): Wid | undefined };
      WAWebFindChatAction: { findOrCreateLatestChat(wid: Wid): Promise<{ chat?: Chat }> };
      WAWebCmd: { Cmd: { openChatBottom(args: { chat: Chat }): unknown } };
    };
    const { require: load } = window as unknown as { require<K extends keyof Modules>(name: K): Modules[K] };
    const wid = load('WAWebWidFactory').createWid(id);
    const { Chat: chats } = load('WAWebCollections');
    const { Cmd } = load('WAWebCmd');
    let alias: Wid | undefined;
    let chat = chats.get(wid);
    if (chat?.id._serialized !== id && (id.endsWith('@c.us') || id.endsWith('@lid'))) {
      const contacts = load('WAWebApiContact');
      alias = id.endsWith('@lid') ? contacts.getPhoneNumber(wid) : contacts.getCurrentLid(wid);
      if (!chat && alias) chat = chats.get(alias);
    }
    chat ??= (await Promise.race([
      load('WAWebFindChatAction').findOrCreateLatestChat(wid),
      new Promise<undefined>(resolve => setTimeout(resolve, 4_000))
    ]))?.chat;
    if (!chat || (chat.id._serialized !== id && chat.id._serialized !== alias?._serialized)) {
      throw new Error('WhatsApp Web could not find the requested chat.');
    }
    const targetChat = chat;
    const title = chat.formattedTitle;
    const header = '#main header [data-testid="conversation-info-header-chat-title"]';
    const matchesHeader = () => Boolean(title && document.querySelector(header)?.textContent === title);
    return {
      matchesHeader,
      async open() {
        // The native command can keep waiting for history after the conversation is already open.
        // Watch the header change while the command settles so the rest of the navigation can proceed.
        const previous = document.querySelector(header)?.textContent;
        const reached = Promise.resolve(Cmd.openChatBottom({ chat: targetChat }));
        let observer: MutationObserver | undefined;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await new Promise<void>((resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('WhatsApp Web did not open the requested chat.')), 5_000);
            const verify = () => { if (matchesHeader()) resolve(); };
            if (title && title !== previous) {
              observer = new MutationObserver(verify);
              observer.observe(document.body, { childList: true, subtree: true, characterData: true });
              verify();
            }
            void reached.then(title ? verify : () => resolve(), reject);
          });
        } finally {
          observer?.disconnect();
          clearTimeout(timeout);
        }
      }
    };
  }, id);
  try {
    check();
    // At phone widths an existing drawer covers the conversation header.
    for (const drawer of [SEARCH_DRAWER, INFO_DRAWER]) {
      const showing = await page.$eval(drawer, element => element.getClientRects().length > 0).catch(() => false);
      if (!showing) continue;
      const close = await control(page, drawer + ' header button', drawer === SEARCH_DRAWER ? 'ic-close' : undefined, 3_000);
      try {
        check();
        await close.click();
      } finally {
        await close.dispose().catch(() => undefined);
      }
      await page.waitForSelector(drawer, { hidden: true, timeout: 3_000 });
    }
    check();
    await target.evaluate(chat => chat.open());
    check();
    if (panel === 'chat') return;
    const button = panel === 'info'
      ? await control(page, '#main header [data-testid="conversation-info-header-button"]', undefined, 4_000)
      : await control(page, '#main header button', 'ic-search', 4_000);
    try {
      if (!await target.evaluate(chat => chat.matchesHeader())) throw new Error('The active WhatsApp conversation changed.');
      check();
      await button.click();
    } finally {
      await button.dispose().catch(() => undefined);
    }
    check();
    await page.waitForSelector(panel === 'info' ? INFO_DRAWER : SEARCH_DRAWER + ' input[role="textbox"]', {
      visible: true, timeout: 4_000
    }).catch(() => { throw new Error('WhatsApp Web did not show the requested panel.'); });
    check();
  } finally {
    await target.dispose().catch(() => undefined);
  }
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

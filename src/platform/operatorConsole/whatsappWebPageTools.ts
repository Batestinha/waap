import type { Page } from 'puppeteer';

/** Use the same native chat model and commands as the pinned client's interface controller. */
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
      WAWebCmd: { Cmd: { openChatBottom(args: { chat: Chat }): unknown; openDrawerMid(chat: Chat): unknown; chatSearch(chat: Chat): unknown } };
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
    return {
      async open() {
        // The native command can keep waiting for history after the conversation is already open.
        // Watch the header change while the command settles so the rest of the navigation can proceed.
        const previous = document.querySelector(header)?.textContent;
        const reached = Promise.resolve(Cmd.openChatBottom({ chat: targetChat }));
        let observer: MutationObserver | undefined;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            reached,
            new Promise<void>((resolve, reject) => {
              timeout = setTimeout(() => reject(new Error('WhatsApp Web did not open the requested chat.')), 5_000);
              if (!title || title === previous) return;
              const verify = () => { if (document.querySelector(header)?.textContent === title) resolve(); };
              observer = new MutationObserver(verify);
              observer.observe(document.body, { childList: true, subtree: true, characterData: true });
              verify();
            })
          ]);
        } finally {
          observer?.disconnect();
          clearTimeout(timeout);
        }
      },
      panel(panel: 'info' | 'search') {
        // These commands address the verified model directly. Their promises can remain pending
        // during history fetches, so the caller checks the native panel separately.
        const opening = panel === 'info' ? Cmd.openDrawerMid(targetChat) : Cmd.chatSearch(targetChat);
        void Promise.resolve(opening).catch(() => undefined);
      }
    };
  }, id);
  try {
    check();
    await target.evaluate(chat => chat.open());
    check();
    if (panel === 'chat') return;
    await target.evaluate((chat, panel) => chat.panel(panel), panel);
    check();
    // Both drawers are native columns. The information drawer has a stable test id and
    // search supplies the input in the drawer header.
    await page.waitForSelector(panel === 'info' ? '[data-testid="chat-info-drawer"]' :
      '[data-wabp-part="drawer"] :is(input[type="text"], [contenteditable="true"][role="textbox"])', {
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

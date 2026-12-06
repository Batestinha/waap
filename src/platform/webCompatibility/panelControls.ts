import type { ElementHandle, Page } from 'puppeteer';
import { browserViewportForDisplay } from '../operatorConsole/whatsappWebViewport';
import { saveViewerEvidence } from './viewerEvidence';

export const compactSizes = [{ width: 390, height: 740 }, { width: 240, height: 340 }] as const;
export const composer = '#main footer [contenteditable="true"][role="textbox"]';

/** Select only controls whose center can receive a native pointer event. The SVG
 * title identifies an upstream icon independently of WhatsApp's UI language. */
export async function control(page: Page, selector: string, icon?: string): Promise<ElementHandle<Element>> {
  const handle = await page.waitForFunction((selector, icon) => {
    for (const node of Array.from(document.querySelectorAll(selector))) {
      if (icon && node.querySelector('svg title')?.textContent !== icon) continue;
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.left >= -1 && r.top >= -1 &&
          r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 &&
          node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return node;
    }
    return false;
  }, {}, selector, icon);
  return handle.asElement() as ElementHandle<Element>;
}

export async function checkControl(page: Page, selector: string, click = false, icon?: string): Promise<void> {
  const handle = await control(page, selector, icon);
  try { if (click) await handle.click(); } finally { await handle.dispose(); }
}

export async function atCompactSizes(page: Page, verify: () => Promise<void>): Promise<void> {
  for (const size of compactSizes) {
    await page.setViewport(browserViewportForDisplay(size));
    await verify();
  }
  await page.setViewport(browserViewportForDisplay(compactSizes[0]));
}

export async function fits(page: Page, selector: string): Promise<void> {
  const handle = await page.waitForFunction(selector => {
    const r = document.querySelector(selector)?.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth + 1 &&
      r.top >= -1 && r.bottom <= innerHeight + 1;
  }, {}, selector);
  await handle.dispose();
}

export async function waitForDismissal(page: Page, selector: string): Promise<void> {
  await page.waitForSelector(selector, { hidden: true });
  await checkControl(page, composer);
}

/**
 * WhatsApp's "What's new on WhatsApp Web" notice opens over the chat list on a newly linked device and again after
 * feature updates. On 12-06 it covered the chat list search on both relinked fixtures, so every journey failed there.
 * It is informational: close it as an operator would, and keep a screenshot as a `notice` record.
 * It is matched without its texts, which WhatsApp translates: the WhatsApp pictogram and a close icon in the popup's
 * title. A real confirmation (log out, delete) has neither, so this never answers one.
 */
export async function closeWhatsNew(page: Page): Promise<boolean> {
  const found = await page.evaluateHandle(() => {
    for (const title of Array.from(document.querySelectorAll('[data-testid="confirm-popup"] [data-testid="popup-title"]'))) {
      const icons = Array.from(title.querySelectorAll('svg title'), icon => icon.textContent);
      if (!icons.includes('wds-picto-whatsapp-outline')) continue;
      const close = Array.from(title.querySelectorAll('button')).find(button => button.querySelector('svg title')?.textContent === 'ic-close');
      if (close) return close;
    }
    return null;
  });
  const button = found.asElement() as ElementHandle<Element> | null;
  if (!button) {
    await found.dispose();
    return false;
  }
  try {
    await saveViewerEvidence(page, 'notice', { notice: 'whats-new', action: 'closed' }).catch(() => undefined);
    await button.click();
  } finally {
    await button.dispose();
  }
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('[data-testid="confirm-popup"] [data-testid="popup-title"] svg title'))
    .some(icon => icon.textContent === 'wds-picto-whatsapp-outline'), { timeout: 10_000 });
  return true;
}

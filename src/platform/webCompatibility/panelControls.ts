import type { ElementHandle, Page } from 'puppeteer';
import { browserViewportForDisplay } from '../operatorConsole/whatsappWebViewport';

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

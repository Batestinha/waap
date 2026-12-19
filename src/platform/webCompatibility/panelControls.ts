import type { ElementHandle, Page } from 'puppeteer';
import { browserViewportForDisplay } from '../operatorConsole/whatsappWebViewport';
import { saveViewerEvidence } from './viewerEvidence';

export const compactSizes = [{ width: 390, height: 740 }, { width: 240, height: 340 }] as const;
export const composer = '#main footer [contenteditable="true"][role="textbox"]';

/** Select only controls whose center can receive a native pointer event. The SVG
 * title identifies an upstream icon independently of WhatsApp's UI language. */
export async function control(page: Page, selector: string, icon?: string, timeout?: number): Promise<ElementHandle<Element>> {
  const handle = await page.waitForFunction((selector, icon) => {
    for (const node of Array.from(document.querySelectorAll(selector))) {
      if (icon && node.querySelector('svg title')?.textContent !== icon) continue;
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.left >= -1 && r.top >= -1 &&
          r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 &&
          node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return node;
    }
    return false;
  }, timeout === undefined ? {} : { timeout }, selector, icon);
  return handle.asElement() as ElementHandle<Element>;
}

/** A control to click: the first match of `selector` (whose first icon is one of `icons`, when given). */
export interface ClickTarget {
  selector: string;
  icons?: readonly string[];
  /** The right button: WhatsApp opens a message's menu on it. */
  button?: 'left' | 'right';
  /** Click the first reachable point of its part in view (its centre, then above and below), not its centre: the
   * newest image bubble is taller than a 240 × 340 viewer, and the composer covers its centre (12-07). */
  visiblePart?: boolean;
}

/** How long a control's box must stay the same before it is clicked, and how many clicks may land elsewhere. */
const steadyClickTiming = { steadyMs: 600, pollMs: 100, attempts: 3 };

/**
 * Clicks a control once it has stopped moving, with a native pointer at its centre. WhatsApp keeps laying out a
 * drawer, the rail or a chat header for a moment after it opens (12-07: a row moved under the pointer, so the click
 * for Tools opened Status, the one for Business profile opened Meta One, and the one for a group's header opened
 * the call menu WhatsApp Business adds there). A click that would still land on another control is stopped before
 * WhatsApp sees it, and the control is clicked again once steady. `show` runs whenever the control is out of reach,
 * to bring it back (the rail, which WhatsApp's own re-render closes).
 */
export async function steadyClick(page: Page, target: ClickTarget, show?: () => Promise<void>): Promise<void> {
  // The page's own wait limit, as for any other control the journey waits for.
  const deadline = Date.now() + page.getDefaultTimeout();
  let seen = false;
  for (let attempt = 1; ; attempt += 1) {
    let box: string | null = null;
    let since = Date.now();
    for (;;) {
      if (Date.now() > deadline) throw new Error((seen ? 'Control did not hold still: ' : 'Control unreachable: ') + target.selector);
      const at = await page.evaluate(({ selector, icons, visiblePart }) => {
        for (const node of Array.from(document.querySelectorAll(selector))) {
          if (icons && !icons.includes(node.querySelector('svg title')?.textContent ?? '')) continue;
          const r = node.getBoundingClientRect();
          if (!(r.width > 0 && r.height > 0)) continue;
          const box = [r.x, r.y, r.width, r.height].join();
          if (!visiblePart) {
            const x = r.x + r.width / 2, y = r.y + r.height / 2;
            const inView = r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
            if (inView && node.contains(document.elementFromPoint(x, y))) return { x, y, box };
            continue;
          }
          const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, innerHeight);
          const x = (Math.max(r.left, 0) + Math.min(r.right, innerWidth)) / 2;
          if (bottom - top < 4 || x < 0 || x > innerWidth) continue;
          for (const share of [0.5, 0.3, 0.7, 0.15, 0.85]) {
            const y = top + (bottom - top) * share;
            if (node.contains(document.elementFromPoint(x, y))) return { x, y, box };
          }
        }
        return null;
      }, target);
      if (at && at.box === box && Date.now() - since >= steadyClickTiming.steadyMs) {
        const landed = await guardedClick(page, target, at);
        if (landed) return;
        break;
      }
      if (at) seen = true;
      else if (show) await show();
      if (!at || at.box !== box) { box = at?.box ?? null; since = Date.now(); }
      await new Promise(resolve => setTimeout(resolve, steadyClickTiming.pollMs));
    }
    if (attempt >= steadyClickTiming.attempts) throw new Error('Click kept landing beside the control: ' + target.selector);
  }
}

/** One native click at `at`; the page drops it (every pointer and mouse event of it) unless it lands in the target. */
async function guardedClick(page: Page, target: ClickTarget, at: { x: number; y: number }): Promise<boolean> {
  await page.evaluate(({ selector, icons }) => {
    const state: { landed: boolean | null; guard?: (event: Event) => void } = { landed: null };
    // Assigned to a member, never named: tsx wraps a named function in a __name helper the page lacks.
    state.guard = event => {
      if (state.landed === null) {
        const hit = event.target instanceof Element ? event.target : null;
        state.landed = Array.from(document.querySelectorAll(selector)).some(node =>
          (!icons || icons.includes(node.querySelector('svg title')?.textContent ?? '')) && Boolean(hit && node.contains(hit)));
      }
      if (!state.landed) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    const guard = state.guard;
    const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'contextmenu'];
    for (const type of types) window.addEventListener(type, guard, true);
    (window as unknown as { __wabpClickGuard?: () => boolean | null }).__wabpClickGuard = () => {
      for (const type of types) window.removeEventListener(type, guard, true);
      return state.landed;
    };
  }, target);
  let landed: boolean | null = null;
  try {
    await page.mouse.click(at.x, at.y, { button: target.button ?? 'left' });
  } finally {
    landed = await page.evaluate(() => {
      const end = (window as unknown as { __wabpClickGuard?: () => boolean | null }).__wabpClickGuard;
      delete (window as unknown as { __wabpClickGuard?: unknown }).__wabpClickGuard;
      return end ? end() : null;
    }).catch(() => null);
  }
  // A click that started a navigation leaves nothing to ask: it reached the page, so count it as landed.
  return landed !== false;
}

export async function checkControl(page: Page, selector: string, click = false, icon?: string): Promise<void> {
  const handle = await control(page, selector, icon);
  try { if (click) await handle.click(); } finally { await handle.dispose(); }
}

/**
 * Waits until a control in a scrolling panel can receive a native pointer event, scrolling to it for as long as it is out
 * of reach. WhatsApp keeps filling or folding a drawer's sections after it opens, which moves the row away after a single
 * scroll: the contact information step failed that way three times on 12-18, in three languages. A control that never
 * comes into reach still fails.
 */
export async function scrolledControl(page: Page, selector: string): Promise<void> {
  const handle = await page.waitForFunction(selector => {
    const nodes = Array.from(document.querySelectorAll(selector));
    for (const node of nodes) {
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.left >= -1 && r.top >= -1 &&
          r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 &&
          node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return true;
    }
    nodes.find(node => node.getClientRects().length > 0)?.scrollIntoView({ block: 'center', behavior: 'instant' });
    return false;
  }, { polling: 200 }, selector);
  await handle.dispose();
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

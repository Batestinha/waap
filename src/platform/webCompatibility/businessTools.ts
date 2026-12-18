import type { ElementHandle, Page } from 'puppeteer';
import { atCompactSizes, checkControl, fits, scrolledControl, steadyClick, type ClickTarget } from './panelControls';

/** The WhatsApp app an account is registered in, as its linked Web client reports it. */
export type WhatsAppApp = 'business' | 'personal';

/**
 * The app the page's account uses. WhatsApp Web's connection model names the platform of the account's primary
 * device: `smba` and `smbi` are WhatsApp Business on Android and iPhone (12-07: `smba` for the Business fixture,
 * `android` for the personal one). Null when the page does not say, so a renamed module never passes for personal.
 */
export async function readWhatsAppApp(page: Page): Promise<WhatsAppApp | null> {
  const platform = await page.evaluate(() => {
    try {
      const { Conn } = (globalThis as unknown as { require: (name: string) => { Conn?: { platform?: unknown } } }).require('WAWebConnModel');
      return typeof Conn?.platform === 'string' ? Conn.platform : null;
    } catch {
      return null;
    }
  }).catch(() => null);
  if (!platform) return null;
  return /^smb/.test(platform) ? 'business' : 'personal';
}

/** Opens and closes the compact layout's navigation rail; the viewer's compact adapter in production. */
export interface CompactNavigation {
  toggleNavigation(): Promise<boolean>;
}

const toolsDrawer = '[data-testid="biz-tools-drawer"]';
const toolsItems = {
  profile: '[data-testid="biz-tools-biz-profile"]',
  catalog: '[data-testid="biz-tools-catalog"]',
  quickReplies: '[data-testid="biz-tools-quick-replies"]',
  lists: '[data-testid="biz-tools-labels"]'
} as const;
/** The drawer column that holds Tools and the panels it opens in place (Quick replies, Lists, Catalog). */
const toolsColumn = '[data-testid="drawer-left"]';
const profileDrawer = '[data-testid="profile-drawer"]';

/**
 * A visible control whose first icon is one of `icons`, inside `scope`, whose centre receives the pointer. WhatsApp
 * swaps an icon for its filled variant while its item is selected (Tools: ic-store → ic-store-filled).
 */
async function iconControl(page: Page, scope: string, icons: readonly string[]): Promise<ElementHandle<Element>> {
  const handle = await page.waitForFunction((scope, icons) => {
    for (const node of Array.from(document.querySelectorAll(scope + ' button, ' + scope + ' [role="button"]'))) {
      if (!icons.includes(node.querySelector('svg title')?.textContent ?? '')) continue;
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 &&
          node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return node;
    }
    return false;
  }, {}, scope, icons);
  return handle.asElement() as ElementHandle<Element>;
}

async function clickIcon(page: Page, scope: string, icons: readonly string[]): Promise<void> {
  await steadyClick(page, { selector: scope + ' button, ' + scope + ' [role="button"]', icons });
}

/** Scrolls a list row into its drawer's view, then requires it to take the pointer at its centre. */
async function reachable(page: Page, selector: string, click = false): Promise<void> {
  const row = await page.waitForSelector(selector, { visible: true });
  if (!row) throw new Error('Business tools item missing');
  try { await row.evaluate(n => n.scrollIntoView({ block: 'center', behavior: 'instant' })); } finally { await row.dispose(); }
  if (click) await steadyClick(page, { selector });
  else await scrolledControl(page, selector);
}

/** Waits for an item under `items` whose icon is one of `icons`, then scrolls it into its scroller's view. */
async function scrollToIcon(page: Page, items: string, icons: readonly string[]): Promise<void> {
  const handle = await page.waitForFunction((items, icons) => {
    const node = Array.from(document.querySelectorAll(items)).find(n => icons.includes(n.querySelector('svg title')?.textContent ?? ''));
    if (!node) return false;
    node.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    return true;
  }, {}, items, icons);
  await handle.dispose();
}

const rail = '[data-wabp-part="nav"]';

/**
 * Clicks an item of the navigation rail, which the compact layout hides until the operator opens it. The layout
 * closes the rail again while WhatsApp re-renders (12-07: right after a reload, before the click), so it reopens the
 * rail whenever the item is out of reach. A short viewer scrolls the rail: the item is scrolled into its view.
 */
async function clickRailItem(page: Page, navigation: CompactNavigation, item: ClickTarget): Promise<void> {
  const show = async () => {
    if (!await page.evaluate(() => document.documentElement.hasAttribute('data-wabp-nav-open'))) await navigation.toggleNavigation();
    await page.evaluate(({ selector, icons }) => {
      Array.from(document.querySelectorAll(selector)).find(node => !icons || icons.includes(node.querySelector('svg title')?.textContent ?? ''))
        ?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }, item);
  };
  await show();
  await steadyClick(page, item, show);
}

/** Opens Tools from the navigation rail. */
async function openTools(page: Page, navigation: CompactNavigation): Promise<void> {
  await clickRailItem(page, navigation, { selector: rail + ' button, ' + rail + ' [role="button"]', icons: ['ic-store', 'ic-store-filled'] });
  await page.waitForSelector(toolsDrawer, { visible: true });
}

/** A panel Tools opens in its own column: its Back and its main action fit at each compact size, and Back returns. */
async function toolsPanel(page: Page, item: string, check: () => Promise<void>): Promise<void> {
  await reachable(page, item, true);
  await page.waitForSelector(toolsDrawer, { hidden: true });
  await atCompactSizes(page, async () => {
    await fits(page, toolsColumn + ' header');
    await iconControl(page, toolsColumn + ' header', ['ic-arrow-back']).then(control => control.dispose());
    await check();
  });
  await clickIcon(page, toolsColumn + ' header', ['ic-arrow-back']);
  await page.waitForSelector(toolsDrawer, { visible: true });
}

/**
 * WhatsApp Business's own tools, followed as an operator would in the compact viewer: Tools from the navigation rail,
 * its rows, then Quick replies, Lists, Catalog and the Business profile, each opened, checked for fit and closed.
 * It never adds, edits or saves anything: the profile editor closes unchanged. Matches test ids and icon names only,
 * so it runs in every fixture language. Ends on the chat list.
 */
export async function checkBusinessTools(page: Page, navigation: CompactNavigation, setStage: (name: string) => void): Promise<void> {
  setStage('Business tools');
  await atCompactSizes(page, async () => {
    // Each size opens Tools again from the rail: the rail's own geometry changes with the window's height.
    await openTools(page, navigation);
    await fits(page, toolsDrawer);
    for (const item of Object.values(toolsItems)) await reachable(page, item);
  });
  setStage('Business quick replies');
  await toolsPanel(page, toolsItems.quickReplies, () => iconControl(page, toolsColumn + ' header', ['ic-add']).then(control => control.dispose()));
  setStage('Business lists');
  await toolsPanel(page, toolsItems.lists, () => iconControl(page, toolsColumn + ' header', ['ic-add-circle']).then(control => control.dispose()));
  setStage('Business catalog');
  await toolsPanel(page, toolsItems.catalog, () => reachable(page, toolsColumn + ' [data-testid="add-item"] button'));
  setStage('Business profile');
  // The editor opens in the next column. The compact layout must put it above the Tools list (12-07: it opened
  // under the list, so the operator saw nothing happen).
  await reachable(page, toolsItems.profile, true);
  await atCompactSizes(page, async () => {
    await fits(page, profileDrawer);
    await iconControl(page, profileDrawer + ' header', ['ic-close']).then(control => control.dispose());
    // Its first field (Description): the form follows the window instead of a desktop-width card.
    await reachable(page, profileDrawer + ' > :not(header) input[role="textbox"]');
  });
  await clickIcon(page, profileDrawer + ' header', ['ic-close']);
  await page.waitForSelector(profileDrawer, { hidden: true });
  await checkControl(page, toolsItems.profile);
  setStage('Business tools back to chats');
  await clickRailItem(page, navigation, { selector: rail + ' [data-navbar-item-index="0"]' });
  await page.waitForSelector(toolsDrawer, { hidden: true });
  await checkControl(page, '#side [data-testid="chat_list_filters_row"]');
}

/** The composer's attachment menu of a Business account also offers its Catalog and Quick replies. */
export async function checkBusinessAttachments(page: Page): Promise<void> {
  const menu = '[role="menu"]:has([role="menuitem"])';
  await atCompactSizes(page, async () => {
    await clickIcon(page, '#main footer', ['ic-attach-file']);
    await fits(page, menu);
    for (const icon of ['ic-store-filled', 'ic-bolt-filled']) {
      await scrollToIcon(page, menu + ' [role="menuitem"]', [icon]);
      await iconControl(page, menu, [icon]).then(control => control.dispose()).catch(() => {
        throw new Error('Business attachment ' + icon + ' unreachable');
      });
    }
    // Only an open menu may receive Escape: without one, WhatsApp closes the chat.
    if (await page.$(menu)) await page.keyboard.press('Escape');
    await page.waitForSelector(menu, { hidden: true });
  });
}

/** Contact information of a Business account opens with its business card. */
export async function checkBusinessContactInfo(page: Page, drawer: string): Promise<void> {
  await reachable(page, drawer + ' [data-testid="business-title"]');
}

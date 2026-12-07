import type { CDPSession, Page } from 'puppeteer';

export interface CompactLayoutHealth {
  state: 'loading' | 'ready' | 'unavailable';
  chatOpen: boolean;
  backAvailable?: boolean;
  navAvailable: boolean;
}

const WORLD = 'wabp-whatsapp-compact-v1';
const BINDING = '__wabpCompactHealth';

// Original implementation. No third-party extension code, generated class names,
// network requests, message text, storage, or WhatsApp application globals.
const CSS = String.raw`
/* WhatsApp's desktop shell has a 512px height floor. A short viewer still
   needs its native header, scroll area and composer inside the viewport. */
html[data-wabp-compact="ready"] [data-wabp-shell],
html[data-wabp-compact="ready"] [data-wabp-part="panes"] {
  min-height: 0 !important; height: 100% !important;
}
@media (max-width: 760px) {
  html[data-wabp-compact="ready"], html[data-wabp-compact="ready"] body {
    min-width: 0 !important; width: 100% !important; height: 100% !important; overflow: hidden !important;
  }
  html[data-wabp-compact="ready"] [data-wabp-shell] {
    min-width: 0 !important; max-width: none !important; width: 100% !important; height: 100% !important;
    margin: 0 !important; top: 0 !important; left: 0 !important;
  }
  html[data-wabp-compact="ready"] [data-wabp-part="panes"] {
    position: relative !important; min-width: 0 !important; width: 100% !important; height: 100% !important;
  }
  html[data-wabp-compact="ready"] [data-wabp-part="side"],
  html[data-wabp-compact="ready"] [data-wabp-part="main"],
  html[data-wabp-compact="ready"] [data-wabp-part="drawer-frame"],
  html[data-wabp-compact="ready"] [data-wabp-part="drawer"] {
    position: absolute !important; inset: 0 !important; width: 100% !important;
    min-width: 0 !important; max-width: none !important; min-height: 0 !important; height: 100% !important;
    flex: none !important; margin: 0 !important; transform: none !important;
    box-sizing: border-box !important;
  }
  html[data-wabp-compact="ready"] [data-wabp-part="side"] { z-index: 3 !important; }
  html[data-wabp-compact="ready"] [data-wabp-part="main"] { z-index: 4 !important; }
  html[data-wabp-compact="ready"] [data-wabp-part="drawer"] { z-index: 6 !important; }
  html[data-wabp-compact="ready"] [data-wabp-part="drawer"][data-wabp-drawer-top] { z-index: 7 !important; }
  /* A drawer's later column holds what its earlier column opened (Business tools → Business profile). Desktop shows
     both; in one pane it goes above the list, whose native z-index is higher. */
  html[data-wabp-compact="ready"] [data-wabp-part="drawer-frame"][data-wabp-column-top] { z-index: 1000 !important; }
  /* WhatsApp Business's profile editor lays its form out in a 440px card with 100px side padding and fixed-width
     rows. Let the body follow the viewer (containers only: icon wrappers keep their native padding box), and keep
     the header's title on one line beside Close and Save. */
  html[data-wabp-compact="ready"] [data-testid="profile-drawer"] > :not(header) * {
    min-width: 0 !important; max-width: 100% !important;
  }
  html[data-wabp-compact="ready"] [data-testid="profile-drawer"] > :not(header) div:has(> div) { box-sizing: border-box !important; }
  html[data-wabp-compact="ready"] [data-testid="profile-drawer"] div:has([data-testid="profile-business-information"]) {
    padding-inline: 0 !important;
  }
  html[data-wabp-compact="ready"] [data-testid="profile-drawer-header"] > span {
    white-space: nowrap !important; overflow: hidden !important; text-overflow: ellipsis !important;
  }
  /* Group info centers native fixed-width quick actions in a padded card.
     Wrap the row when its buttons no longer fit inside the viewer. */
  html[data-wabp-compact="ready"] [data-testid="group-info-top-card-subtitle"] ~ div > [dir]:has(button) {
    flex-wrap: wrap !important;
  }
  /* WhatsApp keeps empty animated columns above the chat panes. Their borders
     otherwise draw vertical lines across the single-pane view. */
  html[data-wabp-compact="ready"] [data-wabp-part="empty"] {
    border: 0 !important; box-shadow: none !important; pointer-events: none !important;
  }
  html[data-wabp-compact="ready"] [data-wabp-part="dialog-host"] {
    position: fixed !important; inset: 0 !important; width: 100% !important; height: 100% !important;
    min-width: 0 !important; max-width: none !important; margin: 0 !important; transform: none !important;
    display: flex !important; align-items: center !important; justify-content: center !important;
    padding: 8px !important; box-sizing: border-box !important; z-index: 1000 !important;
  }
  html[data-wabp-compact="ready"] [data-wabp-part="dialog"] {
    position: relative !important; inset: auto !important; transform: none !important; margin: 0 !important;
    min-width: 0 !important; max-width: calc(100vw - 16px) !important;
    max-height: calc(100dvh - 16px) !important; overflow: auto !important; flex-shrink: 1 !important;
    box-sizing: border-box !important; overflow-wrap: anywhere;
  }
  html[data-wabp-compact="ready"] [data-wabp-part="dialog"] *:not(:has(> [role="switch"], > [role="checkbox"], > input[type="checkbox"])) {
    min-width: 0 !important; max-width: 100% !important; box-sizing: border-box !important;
  }
  /* Keep the native minimum width on checkbox/switch wrappers. Their input
     and visual track are absolute; removing that minimum collapses both. */
  html[data-wabp-compact="ready"] [role="menu"][data-wabp-menu-fit] {
    max-width: calc(100vw - 8px) !important; box-sizing: border-box !important;
    max-height: var(--wabp-menu-room) !important; overflow-y: auto !important;
    translate: var(--wabp-menu-shift) var(--wabp-menu-drop, 0px);
  }
  /* A tip for a navigation-rail button covers the chat search while the rail is hidden. */
  html[data-wabp-compact="ready"]:not([data-wabp-nav-open]) [data-testid="popover"]:has([data-testid$="-nav-nux-tooltip"]) {
    display: none !important;
  }
  /* The expressions popover uses a desktop pixel offset on its portal. */
  html[data-wabp-compact="ready"] :has(> [data-testid="expressions-panel"]) {
    inset-inline: 0 !important; bottom: 70px !important; margin-inline: auto !important;
    width: min(560px, 100vw) !important; max-height: calc(100dvh - 76px) !important;
  }
  html[data-wabp-compact="ready"] [data-testid="expressions-panel"] {
    width: 100% !important; min-width: 0 !important; max-height: calc(100dvh - 82px) !important;
    box-sizing: border-box !important;
  }
  /* The attachment editor occupies a separate desktop column without a native header. */
  html[data-wabp-compact="ready"] [data-testid="drawer-middle"]:has([data-testid="media-editor-canvas"]) {
    position: fixed !important; inset: 0 !important; width: 100% !important; min-width: 0 !important;
    max-width: 100% !important; height: 100% !important; z-index: 8 !important;
  }
  /* Keep the editing tools in one scrollable row, leaving room for the photo
     and caption even in a short viewer. */
  html[data-wabp-compact="ready"] [data-testid="drawer-middle"] :has(> div > [data-testid="media-editor-canvas"]) > :first-child {
    flex-wrap: nowrap !important; justify-content: flex-start !important;
    overflow-x: auto !important; padding: 4px !important;
    flex-shrink: 0 !important; min-width: 0 !important;
  }
  html[data-wabp-compact="ready"] [data-testid="drawer-middle"] :has(> div > [data-testid="media-editor-canvas"]) > :first-child > * {
    flex: none !important; width: auto !important;
    min-width: 0 !important;
  }
  html[data-wabp-compact="ready"] [data-testid="drawer-middle"] :has(> div > [data-testid="media-editor-canvas"]) > :first-child > * > span {
    width: auto !important;
  }
  html[data-wabp-compact="ready"] [data-testid="drawer-middle"] :has(> div > div > [data-testid="media-caption-input-container"]) {
    width: 100% !important; max-width: 100% !important;
    margin-inline: 4px !important;
  }
  html[data-wabp-compact="ready"] [data-testid="drawer-middle"] :has(> div > [data-testid="media-caption-input-container"]) {
    flex: 1 1 auto !important; min-width: 0 !important;
  }
  html[data-wabp-compact="ready"] [data-testid="drawer-middle"] :has(> [data-testid="media-editor-canvas"]) {
    margin: 0 !important; min-height: 0 !important;
  }
  html[data-wabp-compact="ready"] [data-testid="media-editor-canvas"] {
    max-width: 100% !important; max-height: 100% !important;
    display: flex !important; align-items: center;
    justify-content: center;
  }
  html[data-wabp-compact="ready"] [data-testid="media-editor-canvas"] img {
    max-height: 100% !important; max-width: 100% !important;
    object-fit: contain !important;
  }
  /* At short heights the poll form shrinks its options list to zero. Scroll
     the form between the fixed header and footer, including its switch. */
  html[data-wabp-compact="ready"] [data-testid="poll-creation-modal"] :has(> [data-testid="poll-creation-one-more-option-hint"]) {
    overflow-y: auto !important;
  }
  html[data-wabp-compact="ready"] [data-testid="poll-creation-modal"] :has(> [data-testid="poll-creation-one-more-option-hint"]) > * {
    flex-shrink: 0 !important;
  }
  /* The Media hub puts a title, tabs and actions in one desktop header. Keep
     native-sized tab labels on a second row instead of splitting words. */
  html[data-wabp-compact="ready"] [data-testid="media-hub-modal"] [data-testid="popup-contents"] > :first-child {
    flex-wrap: wrap !important; height: auto !important; min-height: 64px !important;
    gap: 4px !important; padding: 8px !important;
  }
  html[data-wabp-compact="ready"] [data-testid="media-hub-modal"] [data-testid="popup-contents"] > :first-child > :first-child {
    flex: 1 !important; width: auto !important;
  }
  html[data-wabp-compact="ready"] [data-testid="media-hub-modal"] [data-testid="popup-contents"] > :first-child > :nth-child(2) {
    flex: 1 0 100% !important; order: 3 !important;
  }
  html[data-wabp-compact="ready"] [data-testid="media-hub-modal"] [role="tab"] {
    white-space: nowrap !important; overflow-wrap: normal !important; min-width: max-content !important;
  }
  /* A chat header's buttons (on WhatsApp Business: Add to list, the call menu, Search, Menu) keep ~280px and left
     the title 9px of a phone-width pane: no chat name, the avatar under the buttons (12-07). The name keeps ~100px
     beside the avatar or takes its own row; the buttons wrap instead of leaving the pane. */
  html[data-wabp-compact="ready"] #main header[data-testid="conversation-header"] {
    flex-wrap: wrap !important; height: auto !important; min-height: 64px !important; row-gap: 0 !important;
  }
  html[data-wabp-compact="ready"] #main header [data-testid="conversation-info-header"] {
    flex: 1 0 auto !important; min-width: 176px !important; min-height: 52px !important;
  }
  html[data-wabp-compact="ready"] #main header[data-testid="conversation-header"] > :last-child {
    margin-inline-start: auto !important; max-width: 100% !important;
  }
  html[data-wabp-compact="ready"] #main header[data-testid="conversation-header"] > :last-child > * {
    flex-wrap: wrap !important; justify-content: flex-end !important; gap: 0 !important;
  }
  html[data-wabp-compact="ready"] #main header[data-testid="conversation-header"] > :last-child > * > * {
    margin-inline: 0 !important;
  }
  /* At 240px those buttons (235px on WhatsApp Business, 242px in a 1:1 Business chat) took two rows under the name:
     a 132px header in a 340px viewer (12-07). Narrower side padding and slightly smaller buttons keep them in one row;
     a header with even more buttons still wraps. */
  @media (max-width: 300px) {
    html[data-wabp-compact="ready"] #main header[data-testid="conversation-header"] { padding-inline: 4px !important; }
    html[data-wabp-compact="ready"] #main header [data-testid="conversation-info-header"] {
      margin-inline-start: -4px !important; padding-inline-start: 4px !important;
    }
    html[data-wabp-compact="ready"] #main header[data-testid="conversation-header"] > :last-child { zoom: 0.9; }
  }
  /* Message rows keep the desktop's side gutters (62px and 57px), ~220px for a bubble in a phone-width pane.
     Fixed-width bubbles (images, reply buttons: 336px) then left the pane, an outgoing one past its left edge. */
  html[data-wabp-compact="ready"] #main [role="row"] :has(> [data-testid="msg-container"]) {
    padding-left: 12px !important; padding-right: 12px !important;
  }
  /* A group shows each sender's picture in the leading gutter (22px to 50px): keep room for it and the bubble's tail.
     The script keeps data-wabp-senders while that chat stays open: a stretch with no picture mounted (only your own
     messages) would otherwise move every bubble 46px sideways. */
  html[data-wabp-compact="ready"] #main:is([data-wabp-senders], :has([data-testid="group-chat-profile-picture"])) [role="row"] :has(> [data-testid="msg-container"]) {
    padding-inline-start: 58px !important;
  }
  /* A message's hover actions (React, Forward) sit beside its bubble, past the pane's edge beside a phone-width bubble
     (12-07). The script measures them and moves them just inside, onto the bubble's top edge. There they overlap the
     bubble, whose body WhatsApp draws at z-index 200; the list still clips them below the header. */
  html[data-wabp-compact="ready"] #main [data-testid="msg-container"] > [data-wabp-bar-fit] {
    translate: var(--wabp-bar-shift, 0px) var(--wabp-bar-drop, 0px) !important; z-index: 1000 !important;
  }
  html[data-wabp-compact="ready"] #main [data-testid="msg-container"] { max-width: 100% !important; }
  /* Reply buttons keep a label on one line and clip it at the bubble's edge: wrap it in a narrower bubble. */
  html[data-wabp-compact="ready"] #main [data-testid="msg-container"] button > div {
    white-space: normal !important; overflow-wrap: anywhere !important;
  }
  html[data-wabp-compact="ready"][data-wabp-chat="true"] [data-wabp-part="side"],
  html[data-wabp-compact="ready"]:not([data-wabp-chat="true"]) [data-wabp-part="main"] {
    visibility: hidden !important; pointer-events: none !important;
  }
  html[data-wabp-compact="ready"] [data-wabp-part="nav"] {
    position: absolute !important; inset: 0 auto 0 0 !important; width: 64px !important;
    min-width: 64px !important; height: 100% !important; z-index: 31 !important;
    transform: translateX(-100%) !important; visibility: hidden !important;
    /* A short viewer cuts off the rail's footer (Media, Settings, Profile): let it scroll instead. */
    overflow-x: hidden !important; overflow-y: auto !important;
  }
  html[data-wabp-compact="ready"][data-wabp-nav-open] [data-wabp-part="nav"] {
    transform: none !important; visibility: visible !important;
  }
  [data-wabp-scrim] { display: none; }
  html[data-wabp-compact="ready"][data-wabp-nav-open] [data-wabp-scrim] {
    display: block; position: fixed; inset: 0; z-index: 30; background: #0008; border: 0; width: 100%; height: 100%;
  }
  html[data-wabp-compact="ready"] [data-wabp-login] {
    min-width: 0 !important; max-width: 100% !important; width: auto !important;
    margin-inline: 0 !important; padding-inline: 12px !important; box-sizing: border-box !important;
  }
}
[data-wabp-scrim] { display: none; }
`;

/** A string on purpose: bundler helpers and Node closures must never leak into the browser. */
export const WHATSAPP_WEB_COMPACT_SOURCE = String.raw`
(() => {
  if (window.top !== window || location.origin !== 'https://web.whatsapp.com' || window.__wabpCompactInstalled) return;
  window.__wabpCompactInstalled = true;
  const start = () => {
    const root = document.documentElement;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(${JSON.stringify(CSS)});
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    let sidePane, panes, nav, mainPane, topDrawer, lastHealth = '', timer, pending, hadAnchors = false;
    const tagged = new Map();
    const columnTops = new Set();
    const shells = new Set();
    const scrim = document.createElement('button');
    scrim.setAttribute('data-wabp-scrim', '');
    scrim.setAttribute('aria-label', 'Close WhatsApp navigation');
    scrim.type = 'button';
    const closeNav = () => {
      if (!root.hasAttribute('data-wabp-nav-open')) return false;
      root.removeAttribute('data-wabp-nav-open'); schedule(); return true;
    };
    window.__wabpCompactCloseNav = closeNav;
    scrim.addEventListener('click', closeNav);
    document.body.append(scrim);
    window.__wabpCompactToggleNav = () => { if (nav && root.getAttribute('data-wabp-compact') === 'ready') { root.toggleAttribute('data-wabp-nav-open'); schedule(); } };
    document.addEventListener('click', event => {
      if (nav && nav.contains(event.target)) setTimeout(closeNav, 0);
    }, true);
    document.addEventListener('keydown', event => { if (event.key === 'Escape') closeNav(); }, true);
    const send = (state, chatOpen = false) => {
      const visible = node => node.isConnected && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
      const backAvailable = state === 'ready' && (chatOpen || root.hasAttribute('data-wabp-nav-open') ||
        [...tagged].some(([node, part]) => ['drawer','dialog'].includes(part) && visible(node)) ||
        [...document.querySelectorAll('[role="menu"], [role="listbox"]')].some(visible));
      const health = JSON.stringify({state, chatOpen, backAvailable, navAvailable: Boolean(nav && nav.isConnected)});
      if (lastHealth === health) return;
      lastHealth = health;
      window.${BINDING}(health);
    };
    const tag = (node, name) => {
      if (!node) return;
      if (node.getAttribute('data-wabp-part') !== name) node.setAttribute('data-wabp-part', name);
      tagged.set(node, name);
    };
    const childOf = (parent, node) => {
      if (!parent || !node || !parent.contains(node)) return null;
      while (node.parentElement !== parent) node = node.parentElement;
      return node;
    };
    // Only empty DIV/SPAN scaffolding, never inspect text or message content.
    const emptyColumn = (node, depth = 0) => depth < 5 && ['DIV','SPAN'].includes(node.tagName) &&
      !node.hasAttribute('role') && [...node.childNodes].every(child =>
        child.nodeType === 8 || (child.nodeType === 1 && emptyColumn(child, depth + 1)));
    // Native fixed-position menus can extend past the bottom or the top at short
    // heights. Keep their anchor where it fits and give each menu its own reachable scrolling area.
    const fitMenus = () => {
      if (innerWidth > 760) return;
      for (const menu of document.querySelectorAll('[role="menu"]:has([role="menuitem"])')) {
        const rect = menu.getBoundingClientRect();
        if (!rect.height) continue;
        const shifted = () => getComputedStyle(menu).translate.split(' ').map(value => parseFloat(value) || 0);
        const left = rect.left - shifted()[0];
        const width = Math.min(rect.width, innerWidth - 8);
        const nativeTop = rect.top - (shifted()[1] || 0);
        menu.style.setProperty('--wabp-menu-shift', (Math.max(4, Math.min(left, innerWidth - width - 4)) - left) + 'px');
        menu.style.setProperty('--wabp-menu-room', Math.max(1, innerHeight - Math.max(0, nativeTop) - 6) + 'px');
        menu.setAttribute('data-wabp-menu-fit', '');
        // A menu anchored by its bottom edge grows upwards, past the top of a
        // short viewer. Measure again: the room above can change its height.
        const measured = () => menu.getBoundingClientRect().top - (shifted()[1] || 0);
        let top = measured();
        if (top < 0) {
          // Keep a strip of the page below it, or a menu taller than the viewer leaves nowhere to tap it away.
          menu.style.setProperty('--wabp-menu-room', Math.max(1, innerHeight - 48) + 'px');
          top = measured();
        }
        menu.style.setProperty('--wabp-menu-drop', (top < 0 ? 4 - top : 0) + 'px');
      }
    };
    // A message's hover actions are a child of its bubble, placed past the bubble's free edge: outside a phone-width
    // pane. Move them just inside the pane, onto the bubble's top edge (above it, below the chat header). They stay
    // part of the bubble, so the pointer keeps them open on its way there.
    const fitBars = main => {
      if (!main) return;
      const pane = main.getBoundingClientRect();
      const header = main.querySelector('header')?.getBoundingClientRect();
      for (const entry of main.querySelectorAll('[data-testid="msg-container"] > * [data-testid="reaction-entry-point"]')) {
        const bar = entry.closest('[data-testid="msg-container"] > *');
        const rect = bar.getBoundingClientRect();
        if (!rect.width) continue;
        const fitted = bar.hasAttribute('data-wabp-bar-fit');
        const shifted = fitted ? getComputedStyle(bar).translate.split(' ').map(value => parseFloat(value) || 0) : [0, 0];
        const left = rect.left - shifted[0], top = rect.top - (shifted[1] || 0);
        if (innerWidth > 760 || (left >= pane.left - 1 && left + rect.width <= pane.right + 1)) {
          if (fitted) bar.removeAttribute('data-wabp-bar-fit');
          continue;
        }
        const bubble = bar.parentElement.getBoundingClientRect();
        const x = Math.max(pane.left + 4, Math.min(left, pane.right - rect.width - 4));
        const y = Math.max(header ? header.bottom + 2 : pane.top, bubble.top - rect.height + 6);
        bar.style.setProperty('--wabp-bar-shift', (x - left) + 'px');
        bar.style.setProperty('--wabp-bar-drop', (y - top) + 'px');
        if (!fitted) bar.setAttribute('data-wabp-bar-fit', '');
      }
    };
    let senderChat = null;
    // The decision is kept: once tagged, this stylesheet itself stretches the host.
    const modals = new WeakSet();
    const nativeModal = (dialog, content) => {
      if (modals.has(dialog)) return true;
      const covers = node => {
        const rect = node.getBoundingClientRect();
        return rect.left <= 2 && rect.top <= 2 && rect.right >= innerWidth - 2 && rect.bottom >= innerHeight - 2 &&
          getComputedStyle(node).pointerEvents !== 'none';
      };
      for (let node = dialog; node && node !== document.body; node = node.parentElement) {
        if (content.some(part => part && (node === part || node.contains(part)))) break;
        if (covers(node) || [...node.children].some(covers)) { modals.add(dialog); return true; }
      }
      return false;
    };
    const inspect = () => {
      pending = null;
      const app = document.getElementById('app');
      // Calls mounts another #side/#pane-side inside a drawer before the chat
      // column. Preserve the known chat anchor; on first load it is the last
      // column, after the navigation drawers.
      const sideNodes = [...document.querySelectorAll('#side')];
      const side = sideNodes.find(node => sidePane && sidePane.contains(node)) || sideNodes.at(-1);
      const main = document.getElementById('main');
      const navItem = app && app.querySelector('[data-navbar-item-index]');
      const nextNav = navItem && navItem.closest('header, [role="navigation"]');
      // The rail and both columns are siblings. This survives a different
      // number of wrappers inside the columns and translated button labels.
      if (nextNav && side && nextNav.parentElement.contains(side)) {
        nav = nextNav; panes = nav.parentElement; sidePane = childOf(panes, side);
        mainPane = childOf(panes, main) || sidePane.nextElementSibling;
      }
      const valid = app && panes && panes.isConnected && nav && nav.isConnected &&
        sidePane && sidePane.isConnected && panes.contains(sidePane) && mainPane && mainPane.isConnected &&
        sidePane !== nav && mainPane !== nav && sidePane !== mainPane && panes.contains(mainPane);
      const qr = !valid && app && app.querySelector('[data-ref] canvas, [data-testid="qrcode"], canvas[aria-label]');
      if (!valid && !qr) {
        root.removeAttribute('data-wabp-compact');
        closeNav();
        send('loading');
        if (!timer) timer = setTimeout(() => { timer = null; send('unavailable'); }, hadAnchors ? 15000 : 45000);
        return;
      }
      if (timer) { clearTimeout(timer); timer = null; }
      hadAnchors = true;
      if (qr) {
        for (let node = qr.parentElement; node && node !== app; node = node.parentElement) node.setAttribute('data-wabp-login', '');
        root.setAttribute('data-wabp-compact', 'ready');
        send('ready');
        return;
      }
      const keep = new Set([panes, nav, sidePane, mainPane]);
      tag(panes, 'panes'); tag(nav, 'nav'); tag(sidePane, 'side'); tag(mainPane, 'main');
      // Closed drawers have no header. Do not stretch their empty animation
      // wrappers, background layers, portals, or dialogs into opaque sheets.
      for (const node of panes.children) {
        if (keep.has(node)) continue;
        // Groups with shared media have an inline role=dialog gallery below
        // this header. It belongs to the drawer's scrolling body.
        const infoHeader = node.querySelector('[data-testid="chat-info-drawer"] > header');
        if (infoHeader || (node.querySelector('header') && !node.querySelector('[role="dialog"]'))) {
          tag(node, 'drawer'); keep.add(node);
          // Navigation drawers have their own desktop columns and animation
          // wrappers inside this pane. Expand the path to each native header,
          // preserving the content's own scrolling and header/body flex layout.
          for (const header of infoHeader ? [infoHeader] : node.querySelectorAll('header')) {
            for (let frame = header.parentElement; frame && frame !== node; frame = frame.parentElement) {
              tag(frame, 'drawer-frame'); keep.add(frame);
            }
          }
        } else {
          for (const column of [node, ...node.children]) if (emptyColumn(column)) {
            tag(column, 'empty'); keep.add(column);
          }
        }
      }
      // One drawer can hold several desktop columns side by side: Business tools keeps its list in the first column
      // (native z-index 300) and opens the Business profile editor in the next (200). In one pane, the last column
      // with content (a native header) is what the operator opened, so it goes on top; closing it removes its header.
      const nextColumnTops = new Set();
      for (const node of keep) {
        if (tagged.get(node) !== 'drawer-frame' || !node.parentElement) continue;
        const columns = [...node.parentElement.children].filter(child => keep.has(child) && tagged.get(child) === 'drawer-frame');
        if (columns.length > 1) nextColumnTops.add(columns.at(-1));
      }
      for (const node of columnTops) if (!nextColumnTops.has(node)) node.removeAttribute('data-wabp-column-top');
      for (const node of nextColumnTops) if (!columnTops.has(node)) node.setAttribute('data-wabp-column-top', '');
      columnTops.clear(); for (const node of nextColumnTops) columnTops.add(node);
      // Desktop can show a new left-hand flow beside an existing right-hand
      // inspector. In one pane, WhatsApp's focused drawer must be on top even
      // when it precedes the inspector in DOM order.
      const drawers = [...keep].filter(node => tagged.get(node) === 'drawer');
      const focusedDrawer = drawers.find(node => node.contains(document.activeElement));
      const nextTopDrawer = focusedDrawer || (drawers.includes(topDrawer) ? topDrawer : drawers.at(-1));
      if (nextTopDrawer !== topDrawer) {
        topDrawer?.removeAttribute('data-wabp-drawer-top');
        topDrawer = nextTopDrawer;
        topDrawer?.setAttribute('data-wabp-drawer-top', '');
      }
      // Modal portals retain desktop widths/offsets independently of the panes.
      // Center their hosts and constrain the dialog itself to the viewport.
      const contentPanes = [sidePane, mainPane, nav, ...[...tagged].filter(([, part]) => part === 'drawer').map(([node]) => node)];
      for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) {
        if (dialog.contains(side) || dialog.contains(main) || dialog.contains(nav)) continue;
        // The message context menu's emoji strip is a non-modal role=dialog
        // portal containing only a menu. Stretching its ancestors to the whole
        // screen puts an invisible hit target above Reply/Edit/Delete.
        if (!dialog.matches('[aria-modal="true"], [role="alertdialog"]') &&
            dialog.querySelector('[role="menu"]') &&
            !dialog.querySelector('input, textarea, [role="textbox"], [role="heading"], h1, h2, h3')) continue;
        // Coach marks and other anchored tips are non-modal dialogs as well. Only
        // a dialog whose native layer covers the screen is a modal; a full-screen
        // host around a tip would take every tap on the chats behind it.
        if (!dialog.matches('[aria-modal="true"], [role="alertdialog"]') && !nativeModal(dialog, [side, main, nav, app, panes])) continue;
        // WhatsApp's inline pinned-message strip also has role="dialog".
        // Only explicit modals/alerts inside content panes need modal sizing.
        if (contentPanes.some(pane => pane.contains(dialog)) && !dialog.matches('[aria-modal="true"], [role="alertdialog"]')) continue;
        tag(dialog, 'dialog'); keep.add(dialog);
        for (let host = dialog.parentElement; host && host !== document.body && host !== app && host !== panes && !host.contains(side) && !host.contains(main) && !contentPanes.includes(host); host = host.parentElement) {
          if (host.matches('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) break;
          tag(host, 'dialog-host'); keep.add(host);
        }
      }
      for (const [node] of tagged) if (!keep.has(node)) { node.removeAttribute('data-wabp-part'); tagged.delete(node); }
      const nextShells = new Set();
      for (let node = panes.parentElement; node && node !== document.body; node = node.parentElement) {
        nextShells.add(node); if (!shells.has(node)) node.setAttribute('data-wabp-shell', '');
      }
      for (const node of shells) if (!nextShells.has(node)) node.removeAttribute('data-wabp-shell');
      shells.clear(); for (const node of nextShells) shells.add(node);
      root.setAttribute('data-wabp-chat', String(Boolean(main)));
      root.setAttribute('data-wabp-compact', 'ready');
      fitMenus();
      fitBars(main);
      // Once a chat has shown a sender's picture, keep its gutter until another chat opens.
      const chatName = main && main.querySelector('header [data-testid="conversation-info-header-chat-title"]')?.textContent;
      if (chatName && main.querySelector('[data-testid="group-chat-profile-picture"]')) senderChat = chatName;
      if (main) main.toggleAttribute('data-wabp-senders', Boolean(chatName) && senderChat === chatName);
      send('ready', Boolean(main));
    };
    const schedule = () => { if (!pending) pending = setTimeout(inspect, 120); };
    window.addEventListener('resize', schedule);
    document.addEventListener('focusin', schedule, true);
    new MutationObserver(schedule).observe(document.body, {subtree:true, childList:true, attributes:true, attributeFilter:['id','data-navbar-item-index','role','aria-modal']});
    inspect();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once:true}); else start();
})();
`;

export class WhatsAppWebCompactAdapter {
  private contextId: number | undefined;
  private mainFrameId: string | undefined;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private constructor(private readonly cdp: CDPSession, private readonly onHealth: (health: CompactLayoutHealth) => void) {}

  static async install(page: Page, onHealth: (health: CompactLayoutHealth) => void): Promise<WhatsAppWebCompactAdapter> {
    const cdp = await page.createCDPSession();
    const adapter = new WhatsAppWebCompactAdapter(cdp, onHealth);
    cdp.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.name === WORLD && context.auxData?.isDefault === false && context.auxData?.frameId === adapter.mainFrameId) adapter.contextId = context.id;
    });
    cdp.on('Runtime.executionContextsCleared', () => {
      adapter.contextId = undefined;
      if (!adapter.closed) {
        adapter.armWatchdog(45000);
        onHealth({state:'loading', chatOpen:false, backAvailable:false, navAvailable:false});
      }
    });
    cdp.on('Runtime.bindingCalled', event => {
      if (adapter.closed || event.name !== BINDING || event.executionContextId !== adapter.contextId || event.payload.length > 256) return;
      try {
        const value = JSON.parse(event.payload) as Partial<CompactLayoutHealth>;
        if (['loading','ready','unavailable'].includes(value.state ?? '') && typeof value.chatOpen === 'boolean' && typeof value.navAvailable === 'boolean') {
          if (value.state === 'loading') { if (!adapter.watchdog) adapter.armWatchdog(15000); }
          else { clearTimeout(adapter.watchdog); adapter.watchdog = undefined; }
          onHealth({state: value.state as CompactLayoutHealth['state'], chatOpen:value.chatOpen, backAvailable:typeof value.backAvailable === 'boolean' ? value.backAvailable : value.chatOpen, navAvailable:value.navAvailable});
        }
      } catch { /* A malformed beacon cannot affect the browser. */ }
    });
    try {
      await cdp.send('Page.enable');
      adapter.mainFrameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
      await cdp.send('Runtime.enable');
      adapter.armWatchdog(45000);
      await cdp.send('Runtime.addBinding', {name:BINDING, executionContextName:WORLD});
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source:WHATSAPP_WEB_COMPACT_SOURCE, worldName:WORLD, runImmediately:true});
      return adapter;
    } catch (error) { adapter.close(); throw error; }
  }

  async toggleNavigation(): Promise<boolean> {
    if (this.closed || this.contextId === undefined) return false;
    const result = await this.cdp.send('Runtime.evaluate', {
      expression:'window.__wabpCompactToggleNav?.()', contextId:this.contextId
    }).catch(() => null);
    return Boolean(result && !result.exceptionDetails);
  }

  async closeNavigation(): Promise<boolean> {
    if (this.closed || this.contextId === undefined) return false;
    const result = await this.cdp.send('Runtime.evaluate', {
      expression: 'window.__wabpCompactCloseNav?.() === true', contextId: this.contextId, returnByValue: true
    }).catch(() => null);
    return result?.result.value === true;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.watchdog);
    void this.cdp.detach().catch(() => undefined);
  }

  private armWatchdog(delay: number): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      if (!this.closed) this.onHealth({state:'unavailable',chatOpen:false,backAvailable:false,navAvailable:false});
    }, delay);
    this.watchdog.unref();
  }
}

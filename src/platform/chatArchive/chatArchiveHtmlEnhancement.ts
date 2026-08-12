import { createHash } from 'node:crypto';

/**
 * Progressive enhancement for self-contained rich HTML archives.
 *
 * Keep this script constant and data-independent. Its exact bytes are hashed
 * into both the document and HTTP Content-Security-Policy, so archived text
 * can never become executable code. The unenhanced document remains a
 * complete newest-first scroll when this script is unavailable.
 */
export const CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT = `(() => {
  'use strict';

  const root = document.documentElement;
  const messagesPanel = document.getElementById('messages-panel');
  const mediaPanel = document.getElementById('media-panel');
  const pageRoot = document.getElementById('archive-message-pages');
  const newestInput = document.getElementById('archive-order-newest');
  const oldestInput = document.getElementById('archive-order-oldest');
  if (!(messagesPanel instanceof HTMLElement)
    || !(mediaPanel instanceof HTMLElement)
    || !(pageRoot instanceof HTMLElement)) {
    return;
  }

  const pages = Array.from(pageRoot.querySelectorAll('.archive-message-page'));
  const entries = Array.from(pageRoot.querySelectorAll('.archive-timeline-entry'));
  const pageSize = Math.max(1, Number(pageRoot.dataset.pageSize) || 50);
  const pageCount = Math.max(1, pages.length);
  let state = { order: 'newest', view: 'messages', page: 1, showAll: false };

  const messageHash = (order, page) => '#archive-view-message-' + order + '-page-' + page;
  const allHash = (order) => '#archive-view-message-' + order + '-all';
  const mediaHash = (order) => '#archive-view-media-' + order;

  const stateFromHash = () => {
    const hash = window.location.hash;
    let match = hash.match(/^#archive-view-message-(newest|oldest)-page-([0-9]+)$/);
    if (match) {
      return {
        order: match[1],
        view: 'messages',
        page: Math.min(pageCount, Math.max(1, Number(match[2]) || 1)),
        showAll: false
      };
    }
    match = hash.match(/^#archive-view-message-(newest|oldest)-all$/);
    if (match) {
      return { order: match[1], view: 'messages', page: 1, showAll: true };
    }
    match = hash.match(/^#archive-view-media-(newest|oldest)$/);
    if (match) {
      return { ...state, order: match[1], view: 'media', showAll: false };
    }
    match = hash.match(/^#archive-view-message-page-([0-9]+)$/);
    if (match) {
      return {
        order: 'newest',
        view: 'messages',
        page: Math.min(pageCount, Math.max(1, Number(match[1]) || 1)),
        showAll: false
      };
    }
    if (hash === '#archive-view-message-all') {
      return { order: 'newest', view: 'messages', page: 1, showAll: true };
    }
    if (hash === '#archive-view-media') {
      return { ...state, order: 'newest', view: 'media', showAll: false };
    }
    return { order: 'newest', view: 'messages', page: 1, showAll: false };
  };

  const orderedEntries = (order) => [...entries].sort((left, right) => {
    const leftTimestamp = Number(left.dataset.archiveTimestamp) || 0;
    const rightTimestamp = Number(right.dataset.archiveTimestamp) || 0;
    const leftIndex = Number(left.dataset.archiveIndex) || 0;
    const rightIndex = Number(right.dataset.archiveIndex) || 0;
    return order === 'newest'
      ? rightTimestamp - leftTimestamp || leftIndex - rightIndex
      : leftTimestamp - rightTimestamp || leftIndex - rightIndex;
  });

  const updateDayLabels = (page) => {
    let previousDay = '';
    for (const entry of page.querySelectorAll('.archive-timeline-entry')) {
      const marker = entry.querySelector('.day');
      const day = entry.dataset.archiveDay || '';
      if (marker instanceof HTMLElement) {
        marker.hidden = day === previousDay;
      }
      previousDay = day;
    }
  };

  const updateNavigation = () => {
    for (const link of document.querySelectorAll('[data-archive-page-link]')) {
      if (!(link instanceof HTMLAnchorElement)) continue;
      const page = Math.min(pageCount, Math.max(1, Number(link.dataset.archivePageLink) || 1));
      link.href = messageHash(state.order, page);
    }
    for (const link of document.querySelectorAll('[data-archive-all-link]')) {
      if (link instanceof HTMLAnchorElement) link.href = allHash(state.order);
    }
    for (const link of document.querySelectorAll('[data-archive-media-link]')) {
      if (link instanceof HTMLAnchorElement) link.href = mediaHash(state.order);
    }
    for (const link of document.querySelectorAll('[data-archive-messages-link]')) {
      if (link instanceof HTMLAnchorElement) {
        link.href = state.showAll ? allHash(state.order) : messageHash(state.order, state.page);
      }
    }
    for (const link of document.querySelectorAll('.media-conversation-link')) {
      if (!(link instanceof HTMLAnchorElement)) continue;
      const page = Math.max(1, Number(
        state.order === 'newest'
          ? link.dataset.archiveNewestPage
          : link.dataset.archiveOldestPage
      ) || 1);
      link.href = messageHash(state.order, page);
      link.textContent = ['Show', 'messages'].join(' ') + ' · Page ' + page;
    }
  };

  const render = () => {
    const ordered = orderedEntries(state.order);
    pages.forEach((page, index) => {
      const list = page.querySelector('.archive-message-page-entries');
      if (!(list instanceof HTMLElement)) return;
      list.replaceChildren(...ordered.slice(index * pageSize, (index + 1) * pageSize));
      updateDayLabels(page);
      page.hidden = state.view !== 'messages' || (!state.showAll && index + 1 !== state.page);
    });

    if (newestInput instanceof HTMLInputElement) newestInput.checked = state.order === 'newest';
    if (oldestInput instanceof HTMLInputElement) oldestInput.checked = state.order === 'oldest';
    messagesPanel.hidden = state.view !== 'messages';
    mediaPanel.hidden = state.view !== 'media';
    root.classList.toggle('archive-media-view', state.view === 'media');
    root.dataset.archiveOrder = state.order;
    root.dataset.archiveView = state.view;
    root.dataset.archiveShowAll = state.showAll ? 'true' : 'false';
    for (const navigation of document.querySelectorAll('.message-pagination-all')) {
      if (navigation instanceof HTMLElement) navigation.hidden = !state.showAll;
    }
    for (const navigation of document.querySelectorAll('.message-pagination:not(.message-pagination-all)')) {
      if (navigation instanceof HTMLElement) navigation.hidden = state.showAll;
    }
    for (const tab of document.querySelectorAll('.tabs a')) {
      if (!(tab instanceof HTMLAnchorElement)) continue;
      const current = (tab.dataset.archiveMessagesLink !== undefined && state.view === 'messages')
        || (tab.dataset.archiveMediaLink !== undefined && state.view === 'media');
      if (current) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    updateNavigation();
  };

  const focusCurrentView = () => {
    const target = state.view === 'media'
      ? mediaPanel
      : state.showAll
        ? messagesPanel
        : pages[state.page - 1] || messagesPanel;
    target.focus({ preventScroll: true });
  };

  const selectOrder = (order) => {
    state = { order, view: 'messages', page: 1, showAll: false };
    const hash = messageHash(order, 1);
    try {
      window.history.replaceState(null, '', hash);
      render();
    } catch {
      if (window.location.hash === hash) render();
      else window.location.hash = hash;
    }
  };

  if (newestInput instanceof HTMLInputElement) {
    newestInput.addEventListener('change', () => {
      if (newestInput.checked) selectOrder('newest');
    });
  }
  if (oldestInput instanceof HTMLInputElement) {
    oldestInput.addEventListener('change', () => {
      if (oldestInput.checked) selectOrder('oldest');
    });
  }
  window.addEventListener('hashchange', () => {
    state = stateFromHash();
    render();
    focusCurrentView();
  });
  window.addEventListener('beforeprint', () => root.classList.add('archive-printing'));
  window.addEventListener('afterprint', () => root.classList.remove('archive-printing'));

  root.classList.add('archive-enhanced');
  state = stateFromHash();
  render();
})();`;

export const CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH = createHash('sha256')
  .update(CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT, 'utf8')
  .digest('base64');

export function chatArchiveHtmlContentSecurityPolicy(input: {
  frameAncestors?: boolean | undefined;
} = {}): string {
  return [
    "default-src 'none'",
    "img-src 'self' data:",
    "media-src 'self' data:",
    "style-src 'unsafe-inline'",
    `script-src 'sha256-${CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH}'`,
    "script-src-attr 'none'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    ...(input.frameAncestors ? ["frame-ancestors 'none'"] : [])
  ].join('; ');
}

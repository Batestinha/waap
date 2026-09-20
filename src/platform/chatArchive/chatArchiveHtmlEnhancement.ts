import { createHash } from 'node:crypto';

/**
 * Progressive enhancement for self-contained rich HTML archives.
 *
 * Keep this script constant and data-independent. Its exact bytes are hashed
 * into both the document and HTTP Content-Security-Policy, so archived text
 * can never become executable code. The unenhanced document remains a
 * complete chronological scroll when this script is unavailable.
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
  const pageCount = Math.max(1, pages.length);
  let state = { start: 'newest', view: 'messages', page: pageCount, showAll: false };
  let initialPositionPending = true;

  const messageHash = (start, page) => '#archive-view-message-' + start + '-page-' + page;
  const allHash = (start) => '#archive-view-message-' + start + '-all';
  const mediaHash = (start) => '#archive-view-media-' + start;
  const startPage = (start) => start === 'newest' ? pageCount : 1;

  const stateFromHash = (hash = window.location.hash) => {
    let match = hash.match(/^#archive-view-message-(newest|oldest)-page-([0-9]+)$/);
    if (match) {
      return {
        start: match[1],
        view: 'messages',
        page: Math.min(pageCount, Math.max(1, Number(match[2]) || 1)),
        showAll: false
      };
    }
    match = hash.match(/^#archive-view-message-(newest|oldest)-all$/);
    if (match) {
      return {
        start: match[1],
        view: 'messages',
        page: startPage(match[1]),
        showAll: true
      };
    }
    match = hash.match(/^#archive-view-media-(newest|oldest)$/);
    if (match) {
      return { ...state, start: match[1], view: 'media', showAll: false };
    }
    match = hash.match(/^#archive-view-message-page-([0-9]+)$/);
    if (match) {
      return {
        start: 'newest',
        view: 'messages',
        page: Math.min(pageCount, Math.max(1, Number(match[1]) || 1)),
        showAll: false
      };
    }
    if (hash === '#archive-view-message-all') {
      return { start: 'newest', view: 'messages', page: pageCount, showAll: true };
    }
    if (hash === '#archive-view-media') {
      return { ...state, start: 'newest', view: 'media', showAll: false };
    }
    return { start: 'newest', view: 'messages', page: pageCount, showAll: false };
  };

  const updateNavigation = () => {
    for (const link of document.querySelectorAll('[data-archive-page-link]')) {
      if (!(link instanceof HTMLAnchorElement)) continue;
      const page = Math.min(pageCount, Math.max(1, Number(link.dataset.archivePageLink) || 1));
      link.href = messageHash(state.start, page);
    }
    for (const link of document.querySelectorAll('[data-archive-all-link]')) {
      if (link instanceof HTMLAnchorElement) link.href = allHash(state.start);
    }
    for (const link of document.querySelectorAll('[data-archive-media-link]')) {
      if (link instanceof HTMLAnchorElement) link.href = mediaHash(state.start);
    }
    for (const link of document.querySelectorAll('[data-archive-messages-link]')) {
      if (link instanceof HTMLAnchorElement) {
        link.href = state.showAll ? allHash(state.start) : messageHash(state.start, state.page);
      }
    }
    for (const link of document.querySelectorAll('[data-archive-start-page-link]')) {
      if (!(link instanceof HTMLAnchorElement)) continue;
      const page = startPage(state.start);
      link.href = messageHash(state.start, page);
      link.textContent = 'Return to page ' + page;
    }
    for (const link of document.querySelectorAll('.media-conversation-link')) {
      if (!(link instanceof HTMLAnchorElement)) continue;
      const page = Math.max(1, Number(link.dataset.archivePage) || 1);
      link.href = messageHash(state.start, page);
      link.textContent = ['Show', 'messages'].join(' ') + ' · Page ' + page;
    }
  };

  const render = () => {
    pages.forEach((page, index) => {
      page.hidden = state.view !== 'messages' || (!state.showAll && index + 1 !== state.page);
    });

    if (newestInput instanceof HTMLInputElement) newestInput.checked = state.start === 'newest';
    if (oldestInput instanceof HTMLInputElement) oldestInput.checked = state.start === 'oldest';
    messagesPanel.hidden = state.view !== 'messages';
    mediaPanel.hidden = state.view !== 'media';
    root.classList.toggle('archive-media-view', state.view === 'media');
    root.dataset.archiveStart = state.start;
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

  const positionCurrentView = (moveFocus) => {
    const target = state.view === 'media'
      ? mediaPanel
      : state.showAll
        ? messagesPanel
        : pages[state.page - 1] || messagesPanel;
    if (moveFocus) target.focus({ preventScroll: true });
    target.scrollIntoView({
      block: state.view === 'messages' && state.start === 'newest' ? 'end' : 'start'
    });
    if (state.view === 'messages' && state.start === 'oldest') {
      const header = document.querySelector('header');
      if (header instanceof HTMLElement) {
        window.scrollBy(0, -header.getBoundingClientRect().height - 8);
      }
    }
  };

  const positionEntry = (entryIndex) => {
    const target = pageRoot.querySelector(
      '.archive-timeline-entry[data-archive-index="' + entryIndex + '"]'
    );
    if (!(target instanceof HTMLElement)) {
      positionCurrentView(true);
      return;
    }
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center' });
  };

  const selectStart = (start) => {
    initialPositionPending = false;
    const page = startPage(start);
    state = { start, view: 'messages', page, showAll: false };
    const hash = messageHash(start, page);
    try {
      window.history.replaceState(null, '', hash);
    } catch { /* Sandboxed blob documents cannot navigate their opaque origin. */ }
    render();
    positionCurrentView(true);
  };

  if (newestInput instanceof HTMLInputElement) {
    newestInput.addEventListener('change', () => {
      if (newestInput.checked) selectStart('newest');
    });
  }
  if (oldestInput instanceof HTMLInputElement) {
    oldestInput.addEventListener('change', () => {
      if (oldestInput.checked) selectStart('oldest');
    });
  }
  for (const link of document.querySelectorAll('a[href^="#archive-view-"]')) {
    if (!(link instanceof HTMLAnchorElement)) continue;
    link.addEventListener('click', (event) => {
      event.preventDefault();
      initialPositionPending = false;
      const hash = link.getAttribute('href') || '';
      state = stateFromHash(hash);
      try {
        window.history.pushState(null, '', hash);
      } catch { /* State navigation also works in an opaque sandbox. */ }
      render();
      if (link.dataset.archiveEntry !== undefined) positionEntry(link.dataset.archiveEntry);
      else positionCurrentView(true);
    });
  }
  window.addEventListener('hashchange', () => {
    initialPositionPending = false;
    state = stateFromHash();
    render();
    positionCurrentView(true);
  });
  window.addEventListener('beforeprint', () => root.classList.add('archive-printing'));
  window.addEventListener('afterprint', () => root.classList.remove('archive-printing'));

  root.classList.add('archive-enhanced');
  state = stateFromHash();
  render();
  requestAnimationFrame(() => positionCurrentView(false));
  window.addEventListener('load', () => {
    if (initialPositionPending) positionCurrentView(false);
  }, { once: true });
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

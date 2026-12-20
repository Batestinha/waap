import { CHAT_ARCHIVE_INTERACTION_FRAME_SCRIPT } from './chatArchiveInteractionFrame';
import { CHAT_ARCHIVE_PENDING_FRAME_SCRIPT } from './chatArchivePendingFrame';
import { createHash } from 'node:crypto';

export const ARCHIVE_AVATAR_DATA_URL = /^data:image\/(?:avif|bmp|gif|jpeg|png|webp);base64,[a-z0-9+/]*={0,2}$/i;

export const CHAT_ARCHIVE_LATEST_SCROLL_SCRIPT = `const latestScroll = (() => {
    let followedScrollTop;
    const active = () => followChat && state.view === 'messages' && root.clientHeight > 0;
    const edge = () => state.start === 'newest' ? 0 : Math.max(0, root.scrollHeight - root.clientHeight);
    const nearEdge = () => Math.abs(window.scrollY - edge()) <= 24;
    const remember = () => {
      followedScrollTop = window.scrollY;
      root.classList.add('archive-following-latest');
    };
    const release = () => {
      followedScrollTop = undefined;
      root.classList.remove('archive-following-latest');
    };
    const scroll = () => {
      window.scrollTo(0, edge());
      remember();
    };
    if (followChat) {
      window.addEventListener('scroll', () => {
        if (active() && nearEdge()) remember();
        else release();
      }, { passive: true });
      // Tick visibility, media and the host's iframe sizing can move the edge after scrolling.
      const keepLatestInView = () => {
        if (active() && window.scrollY === followedScrollTop) scroll();
      };
      window.addEventListener('resize', keepLatestInView);
      if (typeof ResizeObserver === 'function') new ResizeObserver(keepLatestInView).observe(pageRoot);
    }
    return { shouldFollow: () => active() && (nearEdge() || window.scrollY === followedScrollTop), scroll, release };
  })();`;

/**
 * Progressive enhancement for self-contained rich HTML archives.
 *
 * Keep this script constant and data-independent. Its exact bytes are hashed
 * into both the document and HTTP Content-Security-Policy, so archived text
 * can never become executable code. The unenhanced document remains a
 * complete ordered scroll when this script is unavailable.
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
  const archiveChannel = 'topomare.archive';
  const openingPositioned = archiveChannel + '.opening-positioned';
  const embedded = root.dataset.archiveEmbedded === 'true';
  const followChat = embedded && root.dataset.archiveFollowLatest === 'true';
  const mediaBrowser = root.dataset.archiveMediaBrowser === 'true';
  const initialStart = root.dataset.archiveInitialOrder === 'asc' ? 'oldest' : 'newest';
  let state = { start: initialStart, view: mediaBrowser ? 'media' : 'messages', page: 1, showAll: false };
  const entries = Array.from(pageRoot.querySelectorAll('.archive-timeline-entry'));
  const mediaCount = mediaPanel.querySelectorAll('.media-item').length;
  let renderedOrder = '';
  const entryPages = new Map();
  let initialPositionPending = true;
  let hostedControls = false;
  let viewerEnabled = false;
  const pendingMedia = new Set();
  const mediaUrls = new Map();
  let playbackTarget;
  let playingAudio;
  document.addEventListener('play', event => {
    const player = event.target;
    if (!(player instanceof HTMLAudioElement) || player === playingAudio) return;
    playingAudio?.pause();
    playingAudio = player;
  }, true);
  const revealMedia = (element, url) => {
    if (viewerEnabled && element instanceof HTMLVideoElement && element.closest('.archive-visual')) return;
    if (element.getAttribute('src') !== url) element.src = url;
    element.hidden = false;
    const button = element.parentElement.querySelector('[data-archive-load-media]');
    if (button) button.hidden = true;
    // The timeline and gallery share the download. Only the selected player starts.
    if (element === playbackTarget) {
      playbackTarget = undefined;
      if (element.getClientRects().length) element.play().catch(() => {});
    }
  };
  const requestMedia = (element) => {
    const mediaId = element.dataset.archiveMediaId;
    if (!hostedControls || !mediaId) return;
    const cached = mediaUrls.get(mediaId);
    if (cached) { revealMedia(element, cached); return; }
    if (pendingMedia.has(mediaId)) return;
    pendingMedia.add(mediaId);
    window.parent.postMessage({ channel: archiveChannel, version: 1,
      type: 'request-media', mediaId }, '*');
  };
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(records => {
    for (const record of records) if (record.isIntersecting) requestMedia(record.target);
  }, { rootMargin: '180px' }) : undefined;
  const watchImages = (scope = document) => {
    for (const element of scope.querySelectorAll('img[data-archive-media-id], video[data-archive-media-id]')) {
      if (viewerEnabled && element instanceof HTMLVideoElement && element.closest('.archive-visual')) continue;
      if (observer) observer.observe(element);
      else if (element.getClientRects().length) requestMedia(element);
    }
  };
  const unwatchImages = scope => {
    for (const element of scope.querySelectorAll('img[data-archive-media-id], video[data-archive-media-id]')) observer?.unobserve(element);
  };
  const refreshPackMedia = (scope) => {
    for (const element of scope.querySelectorAll('img[data-archive-media-id], video[data-archive-media-id]')) {
      if (observer) { observer.unobserve(element); observer.observe(element); }
      else if (element.getClientRects().length) requestMedia(element);
    }
    for (const video of scope.querySelectorAll('video.sticker-video')) {
      if (video.getAttribute('src')) video.play?.().catch(() => {});
    }
  };
  const postPackSheet = () => {
    if (!embedded || !hostedControls) return;
    window.parent.postMessage({ channel: archiveChannel, version: 1, type: 'sticker-sheet',
      open: document.querySelector('details.sticker-pack.sticker-pack-sheet-open') instanceof HTMLDetailsElement }, '*');
  };
  const packSendButton = (messageId) => {
    for (const candidate of document.querySelectorAll('.sticker-pack-send')) {
      if (candidate instanceof HTMLButtonElement && candidate.dataset.archiveMessageId === messageId) return candidate;
    }
    return undefined;
  };
  const clearPackSelection = (pack) => {
    for (const choice of pack.querySelectorAll('.sticker-choice[aria-pressed="true"]')) {
      choice.setAttribute('aria-pressed', 'false');
    }
    const button = pack.querySelector('.sticker-pack-send');
    if (!(button instanceof HTMLButtonElement) || button.dataset.archiveSending === 'true') return;
    const whole = button.dataset.archivePackLabel;
    if (whole) button.textContent = whole;
  };
  const restorePackSend = (button) => {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.classList.remove('is-sending');
    delete button.dataset.archiveSending;
    const pack = button.closest('details.sticker-pack');
    const count = pack ? pack.querySelectorAll('.sticker-choice[aria-pressed="true"]').length : 0;
    const selected = button.dataset.archiveSelectedLabel;
    const whole = button.dataset.archivePackLabel;
    button.textContent = count > 0 && selected ? selected : (whole || '');
  };
  const markPackSending = (button) => {
    button.dataset.archiveSending = 'true';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.classList.add('is-sending');
    const spin = document.createElement('span');
    spin.className = 'sticker-pack-send-spin';
    spin.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = root.lang === 'pt-PT' ? 'A enviar…' : 'Sending…';
    button.replaceChildren(spin, label);
  };
  document.addEventListener('toggle', event => {
    const details = event.target;
    if (!(details instanceof HTMLDetailsElement)) return;
    if (details.classList.contains('sticker-pack')) {
      details.classList.toggle('sticker-pack-sheet-open', details.open);
      postPackSheet();
      if (details.open) {
        const close = details.querySelector('.sticker-pack-close');
        if (close instanceof HTMLElement) close.focus();
      } else clearPackSelection(details);
    }
    if (!details.open) return;
    refreshPackMedia(details);
  }, true);
  document.addEventListener('click', event => {
    const button = event.target instanceof Element && event.target.closest('[data-archive-load-media]');
    if (!button) return;
    const element = button.parentElement.querySelector('[data-archive-media-id]');
    if (element) {
      button.disabled = true;
      if (element instanceof HTMLMediaElement) playbackTarget = element;
      requestMedia(element);
    }
  });
  window.addEventListener('unload', () => {
    observer?.disconnect();
    for (const url of mediaUrls.values()) URL.revokeObjectURL(url);
  });

  const postHostState = () => {
    if (!hostedControls) return;
    window.parent.postMessage({
      channel: archiveChannel,
      version: 1,
      type: 'state',
      view: state.view,
      mediaCount
    }, '*');
  };

  const messageHash = (start, page) => '#archive-view-message-' + start + '-page-' + page;
  const allHash = (start) => '#archive-view-message-' + start + '-all';
  const mediaHash = (start) => '#archive-view-media-' + start;
  const startPage = () => 1;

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
      return { start: initialStart, view: 'messages', page: 1, showAll: true };
    }
    if (hash === '#archive-view-media') {
      return { ...state, start: 'newest', view: 'media', showAll: false };
    }
    return { start: initialStart, view: 'messages', page: 1, showAll: false };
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
      link.textContent = (root.dataset.archiveReturnPage || 'Return to page') + ' ' + page;
    }
    for (const link of document.querySelectorAll('.media-conversation-link')) {
      if (!(link instanceof HTMLAnchorElement)) continue;
      const page = entryPages.get(link.dataset.archiveEntry) || 1;
      link.href = messageHash(state.start, page);
      link.textContent = (root.dataset.archiveShowMessages || 'Show messages') + ' · ' + (root.dataset.archivePageLabel || 'Page') + ' ' + page;
    }
  };

  const previewObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(items => {
    items.forEach(item => {
      if (item.isIntersecting && item.target instanceof HTMLVideoElement) {
        item.target.preload = 'metadata';
        previewObserver.unobserve(item.target);
      }
    });
  }) : null;
  for (const preview of document.querySelectorAll('[data-archive-preview-for]')) {
    const original = document.getElementById(preview.dataset.archivePreviewFor);
    const asset = original && original.querySelector('img, video, audio');
    if (asset && asset.getAttribute('src')) {
      preview.setAttribute('src', asset.getAttribute('src'));
      // Linked clips load on Play; only already embedded clips preload a frame.
      if (preview instanceof HTMLVideoElement && previewObserver && asset.getAttribute('src').startsWith('data:')) previewObserver.observe(preview);
    }
  }

  if (embedded) {
    let tooltipTarget;
    let tooltip;
    let tooltipTimer;
    const hideTooltip = () => {
      clearTimeout(tooltipTimer);
      tooltip?.remove();
      tooltip = undefined;
      tooltipTarget = undefined;
    };
    const showTooltip = event => {
      if (event.pointerType === 'touch' || !(event.target instanceof Element)) return;
      const button = event.target.closest('button[aria-label]');
      if (!button || button === tooltipTarget || button.disabled
        || (!button.querySelector('svg') && button.textContent.trim().length > 1)
        || (event.type === 'focusin' && !button.matches(':focus-visible'))) return;
      hideTooltip();
      tooltipTarget = button;
      tooltipTimer = setTimeout(() => {
        if (!button.getClientRects().length) return;
        const shortcut = button.getAttribute('aria-keyshortcuts');
        tooltip = document.createElement('span');
        tooltip.className = 'archive-icon-tooltip';
        tooltip.setAttribute('role', 'tooltip');
        tooltip.textContent = button.getAttribute('aria-label') + (shortcut ? ' (' + shortcut + ')' : '');
        document.body.append(tooltip);
        const rect = button.getBoundingClientRect();
        const { width, height } = tooltip.getBoundingClientRect();
        tooltip.style.left = Math.max(4, Math.min(innerWidth - width - 4, rect.left + (rect.width - width) / 2)) + 'px';
        tooltip.style.top = (rect.top >= height + 10 ? rect.top - height - 6 : Math.min(innerHeight - height - 4, rect.bottom + 6)) + 'px';
      }, 500);
    };
    const leaveTooltip = event => {
      if (tooltipTarget?.contains(event.target) && !tooltipTarget.contains(event.relatedTarget)) hideTooltip();
    };
    document.addEventListener('pointerover', showTooltip);
    document.addEventListener('focusin', showTooltip);
    document.addEventListener('pointerout', leaveTooltip);
    document.addEventListener('focusout', leaveTooltip);
    document.addEventListener('pointerdown', hideTooltip);
    document.addEventListener('keydown', event => { if (event.key === 'Escape') hideTooltip(); });
    window.addEventListener('scroll', hideTooltip, { passive: true });
  }
  const locale = root.lang === 'pt-PT' ? 'pt-PT' : 'en-GB';
  const dateLabels = new Intl.DateTimeFormat(locale, { day:'numeric', month:'short', timeZone:'UTC' });
  const datedLabels = new Intl.DateTimeFormat(locale, { day:'numeric', month:'short', year:'numeric', timeZone:'UTC' });
  const clock = new Intl.DateTimeFormat(locale, { hour:'2-digit', minute:'2-digit', hourCycle:'h23', timeZone:'UTC' });
  const near = (a, b) => a && b && a.dataset.archiveSpeaker && a.dataset.archiveSpeaker === b.dataset.archiveSpeaker
    && a.dataset.archiveDay === b.dataset.archiveDay
    && Math.abs(Number(a.dataset.archiveTimestamp) - Number(b.dataset.archiveTimestamp)) <= 300000
    && a.querySelector('.archive-message-row')?.classList.contains('outgoing') === b.querySelector('.archive-message-row')?.classList.contains('outgoing');
  const labelDay = (separator, day) => {
    if (!separator || !day) return;
    const date = new Date(day + 'T00:00:00Z');
    if (!Number.isFinite(date.getTime())) return;
    const today = new Date().toISOString().slice(0, 10);
    separator.title ||= separator.textContent;
    separator.textContent = day === today ? (locale === 'pt-PT' ? 'Hoje' : 'Today')
      : (day.slice(0, 4) === today.slice(0, 4) ? dateLabels : datedLabels).format(date);
  };
  const groupConversation = container => {
    if (!embedded || !container) return;
    const children = [...container.children];
    let day = '';
    children.forEach((entry, index) => {
      if (!entry.matches('.archive-timeline-entry')) return;
      const separator = entry.querySelector(':scope > .day');
      if (separator) {
        separator.hidden = day === entry.dataset.archiveDay;
        if (!separator.hidden) labelDay(separator, entry.dataset.archiveDay);
      }
      day = entry.dataset.archiveDay;
      const row = entry.querySelector('.archive-message-row');
      if (!row) return;
      row.toggleAttribute('data-run-first', !near(entry, children[index - 1]));
      row.toggleAttribute('data-run-last', !near(entry, children[index + 1]));
    });
  };
  const arrangeConversationRow = (entry, bubble) => {
    if (!embedded) return;
    const row = bubble.parentElement;
    const header = bubble.querySelector(':scope > .message-head');
    const time = header?.querySelector('time');
    if (!row?.matches('.message-row:not(.system)') || !time?.dateTime) return;
    const date = new Date(time.dateTime);
    if (!Number.isFinite(date.getTime())) return;
    time.title = time.textContent;
    time.textContent = clock.format(date);
    header.className = 'archive-run-header';
    const tail = time.cloneNode(true);
    tail.className = 'archive-run-time';
    const stack = document.createElement('div');
    stack.className = 'archive-run-content';
    bubble.before(stack);
    stack.append(header, bubble, tail);
    row.classList.add('archive-message-row');
    const toolbar = document.createElement('div');
    toolbar.className = 'archive-message-tools';
    bubble.append(toolbar);
    return toolbar;
  };

  const openingMarker = Number(root.dataset.archiveUnreadMarker);
  const openingCount = Number(root.dataset.archiveUnreadCount);
  const positionOpeningUnread = root.dataset.archiveUnreadPosition === 'true';
  let openingDivider;
  let openingScroll = positionOpeningUnread;
  const placeOpeningDivider = () => {
    if (!Number.isFinite(openingMarker) || !(openingCount > 0)) return;
    const rows = entries.filter(entry => entry.dataset.archiveMessageKind === 'message');
    const newer = entry => Number(entry.dataset.archiveTimestamp) > openingMarker;
    const unread = rows.filter(newer);
    const anchor = root.dataset.archiveUnreadAnchor;
    if (openingDivider) openingDivider.remove();
    if (rows.length === unread.length && anchor && !rows.some(row => row.dataset.archiveMessageId === anchor)) return;
    const adjacent = state.start === 'newest' ? unread.at(-1) : unread[0];
    if (!adjacent) return;
    if (!openingDivider) {
      openingDivider = document.createElement('div');
      openingDivider.className = 'day archive-live-divider';
      openingDivider.setAttribute('role', 'separator');
      const count = openingCount >= 100 ? '99+' : String(openingCount);
      openingDivider.textContent = root.lang === 'pt-PT' ? 'Novas mensagens (' + count + ')' : 'New messages (' + count + ')';
      openingDivider.setAttribute('aria-label', openingDivider.textContent);
    }
    if (state.start === 'newest') adjacent.after(openingDivider); else adjacent.before(openingDivider);
  };

  const kindOrder = { message: 0, 'reaction-event': 1, 'object-state-event': 2 };
  const stateEventOrder = (a, b) => {
    const left = a.dataset.archiveStateSource;
    const right = b.dataset.archiveStateSource;
    if (!left || !right) return 0;
    if (a.dataset.archiveStateKind !== 'POLL_VOTE' || b.dataset.archiveStateKind !== 'POLL_VOTE') return left.localeCompare(right);
    const received = Number(a.dataset.archiveStateReceived || -Infinity) - Number(b.dataset.archiveStateReceived || -Infinity);
    return received || (left === right ? 0 : left < right ? -1 : 1);
  };
  const entryOrder = (a, b) => Number(a.dataset.archiveTimestamp) - Number(b.dataset.archiveTimestamp)
    || (embedded && a.dataset.archiveMessageId && b.dataset.archiveMessageId
      ? (kindOrder[a.dataset.archiveMessageKind] ?? 2) - (kindOrder[b.dataset.archiveMessageKind] ?? 2)
        || stateEventOrder(a, b)
        || (a.dataset.archiveSortId || a.dataset.archiveMessageId).localeCompare(b.dataset.archiveSortId || b.dataset.archiveMessageId)
      : Number(a.dataset.archiveIndex) - Number(b.dataset.archiveIndex));
  const orderDirection = () => state.start === 'newest' ? -1 : 1;
  const insertTimelineEntry = (container, entry) => {
    const direction = orderDirection();
    const next = [...container.children].find(row => row !== entry && row.matches('.archive-timeline-entry')
      && direction * entryOrder(row, entry) > 0);
    if (next) {
      // A divider immediately before a row belongs to that row.
      const previous = next.previousElementSibling;
      container.insertBefore(entry, previous?.matches('.archive-live-divider') ? previous : next);
    } else container.append(entry);
  };
  const render = () => {
    if (renderedOrder !== state.start) {
      renderedOrder = state.start;
      const direction = state.start === 'newest' ? -1 : 1;
      entries.sort((a, b) => direction * entryOrder(a, b));
      const size = embedded ? Math.max(1, entries.length) : Number(pageRoot.dataset.pageSize) || 50;
      pages.forEach((page, pageIndex) => {
        const container = page.querySelector('.archive-message-page-entries');
        if (!container) return;
        let previousDay = '';
        entries.slice(pageIndex * size, (pageIndex + 1) * size).forEach(entry => {
          container.appendChild(entry);
          const day = entry.querySelector('.day');
          if (day instanceof HTMLElement) day.hidden = entry.dataset.archiveDay === previousDay;
          previousDay = entry.dataset.archiveDay;
          entryPages.set(entry.dataset.archiveIndex, pageIndex + 1);
        });
      });
      placeOpeningDivider();
      pages.forEach(page => groupConversation(page.querySelector('.archive-message-page-entries')));
    }
    const direction = state.start === 'newest' ? -1 : 1;
    const mediaList = mediaPanel.querySelector('.media-list');
    if (mediaList) Array.from(mediaList.querySelectorAll('.media-item')).sort((a, b) => {
      const ai = a.querySelector('[data-archive-entry]'); const bi = b.querySelector('[data-archive-entry]');
      return direction * (Number(ai && ai.dataset.archiveEntry) - Number(bi && bi.dataset.archiveEntry));
    }).forEach(item => mediaList.appendChild(item));
    pages.forEach((page, index) => {
      page.hidden = state.view !== 'messages' || (!state.showAll && index + 1 !== state.page);
    });

    if (newestInput instanceof HTMLInputElement) newestInput.checked = state.start === 'newest';
    if (oldestInput instanceof HTMLInputElement) oldestInput.checked = state.start === 'oldest';
    messagesPanel.hidden = state.view !== 'messages';
    mediaPanel.hidden = state.view !== 'media';
    root.classList.toggle('archive-media-view', state.view === 'media');
    if (playingAudio && !playingAudio.getClientRects().length) {
      playingAudio.pause();
      playingAudio = undefined;
    }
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
    postHostState();
  };

  const positionCurrentView = (moveFocus) => {
    if (embedded) {
      initialPositionPending = false;
      interaction.suspendEarlier();
    }
    const target = state.view === 'media'
      ? mediaPanel
      : state.showAll
        ? messagesPanel
        : pages[state.page - 1] || messagesPanel;
    if (moveFocus) target.focus({ preventScroll: true });
    target.scrollIntoView({
      block: 'start'
    });
    if (state.view === 'messages') {
      const header = document.querySelector('header');
      if (header instanceof HTMLElement && ['sticky', 'fixed'].includes(getComputedStyle(header).position)) {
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
  for (const form of document.querySelectorAll('[data-archive-page-jump]')) {
    if (!(form instanceof HTMLFormElement)) continue;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const input = form.querySelector('input[type="number"]');
      if (!(input instanceof HTMLInputElement)) return;
      const page = Math.min(pageCount, Math.max(1, Math.trunc(Number(input.value)) || 1));
      initialPositionPending = false;
      state = { ...state, view: 'messages', page, showAll: false };
      try {
        window.history.pushState(null, '', messageHash(state.start, page));
      } catch { /* State navigation also works in an opaque sandbox. */ }
      render();
      positionCurrentView(true);
    });
  }
  document.addEventListener('click', event => {
      const target = event.target instanceof Element ? event.target : null;
      const choice = target && target.closest('.sticker-choice');
      if (choice instanceof HTMLButtonElement) {
        event.preventDefault();
        const pack = choice.closest('details.sticker-pack');
        const button = pack && pack.querySelector('.sticker-pack-send');
        if (button instanceof HTMLButtonElement && button.dataset.archiveSending === 'true') return;
        const pressed = choice.getAttribute('aria-pressed') === 'true';
        choice.setAttribute('aria-pressed', pressed ? 'false' : 'true');
        if (button instanceof HTMLButtonElement) {
          const count = pack.querySelectorAll('.sticker-choice[aria-pressed="true"]').length;
          const selected = button.dataset.archiveSelectedLabel;
          const whole = button.dataset.archivePackLabel;
          if (whole) button.textContent = count > 0 && selected ? selected : whole;
        }
        return;
      }
      const closePack = target && target.closest('.sticker-pack-close');
      if (closePack instanceof HTMLButtonElement) {
        event.preventDefault();
        const pack = closePack.closest('details.sticker-pack');
        if (pack instanceof HTMLDetailsElement) {
          pack.open = false;
          pack.classList.remove('sticker-pack-sheet-open');
        }
        return;
      }
      const control = event.target instanceof Element && event.target.closest('[data-archive-host-action]');
      if (!(control instanceof HTMLButtonElement)) return;
      if (!embedded || !hostedControls) return;
      const action = control.dataset.archiveHostAction;
      if (action === 'show-message' && control.dataset.archiveMessageId) {
        window.parent.postMessage({ channel: archiveChannel, version: 1,
          type: 'show-message', messageId: control.dataset.archiveMessageId, scrollTop: window.scrollY }, '*');
      }
      if (action === 'download-media' && control.dataset.archiveMediaId) {
        window.parent.postMessage({ channel: archiveChannel, version: 1,
          type: 'download-media', mediaId: control.dataset.archiveMediaId }, '*');
      }
      if (action === 'send-sticker-pack' && control.dataset.archiveMessageId) {
        if (control.dataset.archiveSending === 'true') return;
        const pack = control.closest('details.sticker-pack');
        const seen = new Set();
        const mediaIds = [];
        if (pack) {
          for (const selected of pack.querySelectorAll('.sticker-choice[aria-pressed="true"]')) {
            const id = selected.dataset.archiveStickerId;
            if (id && !seen.has(id)) { seen.add(id); mediaIds.push(id); }
          }
        }
        markPackSending(control);
        window.parent.postMessage({ channel: archiveChannel, version: 1,
          type: 'send-sticker-pack', messageId: control.dataset.archiveMessageId,
          ...(mediaIds.length ? { mediaIds } : {}) }, '*');
      }
  });
  const dismissMessageMenu = () => { if (embedded && hostedControls) window.parent.postMessage({channel:archiveChannel,version:1,type:'dismiss-menu'}, '*'); };
  document.addEventListener('pointerdown', event => { if (!(event.target instanceof Element) || !event.target.closest('.message-menu-button')) dismissMessageMenu(); });
  const closeEnlarge = () => document.getElementById('archive-enlarge')?.remove();
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest('#archive-enlarge')) {
      if (target.id === 'archive-enlarge' || target.closest('[data-archive-enlarge-close]')) closeEnlarge();
      return;
    }
    const image = target.closest('img[data-archive-enlarge]');
    if (!(image instanceof HTMLImageElement)) return;
    const source = image.currentSrc || image.getAttribute('src');
    if (!source) return;
    event.preventDefault();
    closeEnlarge();
    const dialog = document.createElement('div');
    dialog.id = 'archive-enlarge';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    const enlarged = document.createElement('img');
    enlarged.src = source;
    enlarged.alt = image.alt;
    const close = document.createElement('button');
    close.type = 'button';
    close.dataset.archiveEnlargeClose = '';
    close.setAttribute('aria-label', root.lang === 'pt-PT' ? 'Fechar' : 'Close');
    close.textContent = root.lang === 'pt-PT' ? 'Fechar' : 'Close';
    dialog.append(enlarged, close);
    document.body.append(dialog);
  });
  document.addEventListener('loadedmetadata', event => {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || !video.videoWidth || !video.videoHeight) return;
    if (!video.closest('.archive-visual')) return;
    video.style.aspectRatio = video.videoWidth + ' / ' + video.videoHeight;
  }, true);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.repeat) return;
    const editing = event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]');
    const key = event.key.toLowerCase();
    const control = event.ctrlKey && !event.metaKey;
    const search = (event.ctrlKey || event.metaKey) && !event.shiftKey && key === 'k';
    const preferences = control && !event.shiftKey && key === ',';
    const shortcuts = control && (key === '?' || event.code === 'Slash' && key === '/' && event.shiftKey);
    const unmodified = !event.ctrlKey && !event.metaKey;
    const mainMenu = unmodified && !event.shiftKey && event.key === 'F10';
    const shortcut = search || preferences || shortcuts || mainMenu || (unmodified && !editing && key === '/');
    if (shortcut && embedded && hostedControls) {
      event.preventDefault();
      window.parent.postMessage({channel:archiveChannel,version:1,type:'keyboard-shortcut',
        key: shortcuts ? '?' : mainMenu ? 'F10' : key, ctrlKey: search || preferences || shortcuts}, '*');
      return;
    }
    if (event.key !== 'Escape') return;
    const enlargeOpen = Boolean(document.getElementById('archive-enlarge'));
    closeEnlarge();
    const sheet = document.querySelector('details.sticker-pack.sticker-pack-sheet-open');
    if (sheet instanceof HTMLDetailsElement) {
      sheet.open = false;
      sheet.classList.remove('sticker-pack-sheet-open');
    }
    if (embedded && hostedControls && !enlargeOpen && !sheet) {
      window.parent.postMessage({channel:archiveChannel,version:1,type:'keyboard-shortcut',key:'Escape'}, '*');
    } else dismissMessageMenu();
  });
  function messageMenu(entry, x, y) {
    if (!embedded || !hostedControls || !entry.dataset.archiveMessageId || entry.hasAttribute('data-archive-deleted')) return;
    const messageType = entry.dataset.archiveMessageType;
    const copyText = document.documentElement.dataset.archiveLiveMessageMenu === 'true' ? undefined : entry.dataset.archiveCopyText;
    window.parent.postMessage({
      channel: archiveChannel, version: 1, type: 'message-menu', messageId: entry.dataset.archiveMessageId, copyText,
      context: entry.dataset.archiveMenuContext ? JSON.parse(entry.dataset.archiveMenuContext) : undefined, x, y,
      ...(typeof messageType === 'string' && /^[a-z0-9_-]{1,64}$/.test(messageType) ? { messageType } : {})
    }, '*');
  }
  const messageEntry = target =>
    target instanceof Element && target.closest('.message, .message-menu-button')
      ? target.closest('.archive-timeline-entry[data-archive-message-kind="message"][data-archive-message-id]')
      : null;
  document.addEventListener('contextmenu', event => {
    if (!embedded || !hostedControls || !(event.target instanceof Element)
      || event.target.closest('a, input, textarea, video, audio')) return;
    if (interaction.selecting) { event.preventDefault(); return; }
    const entry = messageEntry(event.target);
    if (!entry) return;
    event.preventDefault();
    messageMenu(entry, event.clientX, event.clientY);
  });
  document.addEventListener('keydown', event => {
    if (!embedded || !hostedControls || interaction.selecting || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
    const entry = messageEntry(event.target);
    const button = entry?.querySelector('.message-menu-button');
    if (!button) return;
    event.preventDefault();
    const rect = button.getBoundingClientRect();
    messageMenu(entry, rect.right, rect.bottom);
  });
  const enhanceEntries = items => { for (const entry of items) {
    if (entry.dataset.archiveMessageKind !== 'message' || !entry.dataset.archiveMessageId || entry.hasAttribute('data-archive-deleted')) continue;
    const bubble = entry.querySelector('.message');
    if (!(bubble instanceof HTMLElement) || entry.querySelector('.message-menu-button')) continue;
    const button = document.createElement('button'); button.type='button'; button.className='message-menu-button'; const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [name, value] of Object.entries({ viewBox:'0 0 24 24', width:'16', height:'16', 'aria-hidden':'true' })) icon.setAttribute(name, value);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const glyph = embedded
      ? { d: 'M6 12h.01 M12 12h.01 M18 12h.01',
          'stroke-linecap':'round', 'stroke-width':'3' }
      : { d:'m6 9 6 6 6-6', 'stroke-width':'2' };
    for (const [name, value] of Object.entries({ ...glyph, fill:'none', stroke:'currentColor' })) path.setAttribute(name, value);
    icon.append(path); button.append(icon);
    const actionLabel = document.documentElement.lang === 'pt-PT' ? 'Ações da mensagem' : 'Message actions';
    button.setAttribute('aria-label', actionLabel);
    button.setAttribute('aria-keyshortcuts', 'Shift+F10');
    button.addEventListener('click', event => { const rect=button.getBoundingClientRect(); messageMenu(entry,rect.right,rect.bottom); event.stopPropagation(); });
    const formButton = bubble.querySelector('.archive-form-open');
    formButton?.addEventListener('click', () => {
      if (embedded && hostedControls) window.parent.postMessage({channel:'wabp.forms',version:1,type:'open-form',messageId:entry.dataset.archiveMessageId}, '*');
    });
    const toolbar = arrangeConversationRow(entry, bubble);
    (toolbar || bubble).append(button);
  } };
  ${CHAT_ARCHIVE_INTERACTION_FRAME_SCRIPT}
  enhanceEntries(entries);
  let liveDivider, latestLiveEntry, liveUnread = false;
  let liveReadObserver, latestLiveVisible = false;
  ${CHAT_ARCHIVE_LATEST_SCROLL_SCRIPT}
  const stopWatchingLiveRead = () => {
    liveReadObserver?.disconnect(); liveReadObserver = undefined;
    window.removeEventListener('resize', watchLiveRead);
    document.removeEventListener('visibilitychange', markLiveRead);
  };
  const markLiveRead = () => {
    if (!liveUnread || !latestLiveVisible || document.hidden || state.view !== 'messages') return;
    liveUnread = false;
    stopWatchingLiveRead();
    window.parent.postMessage({ channel:archiveChannel, version:1, type:'live-read' }, '*');
  };
  const watchLiveRead = () => {
    liveReadObserver?.disconnect(); latestLiveVisible = false;
    if (!liveUnread || !latestLiveEntry || typeof IntersectionObserver === 'undefined') return;
    const target = latestLiveEntry;
    // A short message must be at least half visible; long messages need half
    // the viewport. Observe only the newest arrival, including parent clipping.
    const threshold = Math.min(0.5, innerHeight / (2 * Math.max(1, target.getBoundingClientRect().height)));
    const observer = new IntersectionObserver(changes => {
      if (liveReadObserver !== observer || latestLiveEntry !== target) return;
      const entry = changes.find(change => change.target === target);
      if (!entry) return;
      latestLiveVisible = entry.isIntersecting && entry.intersectionRatio + 0.0001 >= threshold;
      markLiveRead();
    }, { threshold });
    liveReadObserver = observer;
    observer.observe(target);
    window.addEventListener('resize', watchLiveRead);
    document.addEventListener('visibilitychange', markLiveRead);
  };
  let liveIndex = embedded ? entries.reduce((max, entry) => Math.max(max, Number(entry.dataset.archiveIndex) || 0), 0) : 0;
  const entryKey = entry => entry.dataset.archiveMessageKind === 'reaction-event' && entry.dataset.archiveReactionKey
    ? 'reaction-event:' + entry.dataset.archiveReactionKey
    : entry.dataset.archiveMessageKind + ':' + entry.dataset.archiveMessageId;
  const knownEntries = new Set(embedded ? entries.map(entryKey) : []);
  const providerKey = entry => entry.dataset.archiveMenuContext
    ? stanzaKey(JSON.parse(entry.dataset.archiveMenuContext).providerMessageId) : undefined;
  const avatarSheet = embedded ? document.querySelector('style#archive-avatar-assets')?.sheet : undefined;
  const avatarSelectors = new Set(Array.from(avatarSheet?.cssRules ?? [], rule => rule.selectorText));
  const avatarRule = /^(\\.archive-avatar-[a-f0-9]{64}) [{] background-image: url[(]"${ARCHIVE_AVATAR_DATA_URL.source.slice(1, -1)}"[)]; [}]$/i;
  const importAvatarRules = (parsed, mounted) => {
    const sourceCss = parsed.querySelector('style#archive-avatar-assets')?.textContent;
    if (!avatarSheet || !sourceCss) return;
    const needed = new Set();
    for (const entry of mounted) {
      for (const avatar of entry.querySelectorAll('.avatar-image')) {
        for (const className of avatar.classList) {
          const selector = '.' + className;
          if (className.startsWith('archive-avatar-') && !avatarSelectors.has(selector)) needed.add(selector);
        }
      }
    }
    if (!needed.size) return;
    // Add only data-image rules referenced by rows that are actually mounted.
    for (const line of sourceCss.split('\\n')) {
      const rule = avatarRule.exec(line.trim());
      if (!rule || !needed.delete(rule[1])) continue;
      avatarSheet.insertRule(rule[0], avatarSheet.cssRules.length);
      avatarSelectors.add(rule[1]);
    }
  };
  const pendingAvatarUrl = ${ARCHIVE_AVATAR_DATA_URL};
  ${CHAT_ARCHIVE_PENDING_FRAME_SCRIPT}
  let restoreAnchorFrame;
  let previousOverflowAnchor;
  const appendLive = (message, mode = 'live') => {
    const earlier = mode === 'earlier';
    const refresh = mode === 'refresh';
    const reply = (count, error) => !refresh && window.parent.postMessage({ channel:archiveChannel, version:1,
      type:earlier ? 'earlier-applied' : 'live-appended', requestId:message.requestId, count, unread:liveUnread, ...(error ? {error} : {}) }, '*');
    const container = pages[state.page - 1]?.querySelector('.archive-message-page-entries');
    if ((!refresh && !Number.isSafeInteger(message.requestId)) || typeof message.html !== 'string'
      || message.html.length > 8 * 1024 * 1024 || !container || state.view !== 'messages') {
      reply(0, 'Invalid live archive page'); return;
    }
    if (earlier && interaction.dragging) { reply(0, 'selection-drag'); return false; }
    const parsed = new DOMParser().parseFromString(message.html, 'text/html');
    if (earlier && !parsed.querySelector('#archive-message-pages .archive-message-page-entries')) {
      reply(0, 'Invalid archive transcript'); return false;
    }
    const sources = Array.from(parsed.querySelectorAll('#archive-message-pages .archive-timeline-entry[data-archive-message-id]'));
    const keptReactionKeys = new Map();
    const syncTargets = new Set();
    for (const source of sources) {
      if (source.dataset.archiveMessageKind === 'message' && source.dataset.archiveReactionSync === '1') {
        syncTargets.add(source.dataset.archiveMessageId);
      }
      if (source.dataset.archiveMessageKind === 'reaction-event' && source.dataset.archiveReactionTarget) {
        syncTargets.add(source.dataset.archiveReactionTarget);
        const keys = keptReactionKeys.get(source.dataset.archiveReactionTarget) || new Set();
        keys.add(source.dataset.archiveReactionKey || source.dataset.archiveMessageId);
        keptReactionKeys.set(source.dataset.archiveReactionTarget, keys);
      }
    }
    const headEntry = entries.find(entry => entry.isConnected && entry.dataset.archiveMessageKind === 'message'
      && entry.dataset.archiveMessageId === message.previousHeadId);
    const parsedEdge = Date.parse(message.previousHeadSentAt);
    const edge = Number.isFinite(parsedEdge) ? parsedEdge : headEntry ? Number(headEntry.dataset.archiveTimestamp) : NaN;
    const adopt = source => {
      const entry = document.importNode(source, true);
      // Only inert message markup crosses the frame bridge. The document's
      // original CSP and enhancement script remain in force.
      for (const node of entry.querySelectorAll('script, iframe, object, embed, meta, link, style')) node.remove();
      return entry;
    };
    const added = [];
    const replaced = [];
    for (const source of sources) {
      if (refresh && (source.dataset.archiveMessageKind !== 'message' || source.dataset.archiveMessageId !== message.messageId)) continue;
      const stamp = Number(source.dataset.archiveTimestamp);
      if (!Number.isFinite(stamp)) continue;
      const key = entryKey(source);
      const kind = source.dataset.archiveMessageKind;
      const existing = entries.find(entry => entry.isConnected && entryKey(entry) === key);
      if (kind === 'message') {
        const refreshRow = source.dataset.archiveLiveTarget === 'refresh';
        const sync = source.dataset.archiveContentSync === '1' || source.dataset.archiveReactionSync === '1';
        if (existing && !earlier && (refresh || refreshRow || sync)) replaced.push({ existing, source });
        // Crew bots each store a group message. The preferred copy can arrive after the one already shown.
        const crewKey = mode === 'live' && !existing && !knownEntries.has(key) ? providerKey(source) : undefined;
        const otherCopy = crewKey && entries.find(entry => entry.isConnected && entry.dataset.archiveMessageKind === 'message'
          && providerKey(entry) === crewKey);
        if (otherCopy) { replaced.push({ existing: otherCopy, source }); continue; }
        const previousHead = source.dataset.archiveMessageId === message.previousHeadId;
        if (refresh || (!earlier && refreshRow) || existing || knownEntries.has(key) || (previousHead && source.dataset.archiveLiveTarget !== 'arrival')) continue;
      } else if (kind === 'reaction-event') {
        if (existing) { if (!earlier) replaced.push({ existing, source }); continue; }
        if (knownEntries.has(key) || (!earlier && Number.isFinite(edge) && stamp <= edge)) continue;
      } else if (existing || knownEntries.has(key) || source.dataset.archiveMessageId === message.previousHeadId) continue;
      const entry = adopt(source);
      entry.dataset.archiveIndex = String(++liveIndex);
      knownEntries.add(key);
      added.push(entry);
    }
    const removed = [];
    for (const target of mode === 'live' ? syncTargets : []) {
      const keep = keptReactionKeys.get(target) || new Set();
      for (const entry of entries) {
        if (!entry.isConnected || entry.dataset.archiveMessageKind !== 'reaction-event') continue;
        if (entry.dataset.archiveReactionTarget !== target) continue;
        const key = entry.dataset.archiveReactionKey || entry.dataset.archiveMessageId;
        if (!keep.has(key)) removed.push(entry);
      }
    }
    if (!added.length && !replaced.length && !removed.length) { reply(0); return !refresh; }
    // Measure against the old edge. Even refreshing the last bubble can change its height.
    const followLatest = !earlier && added.some(entry => entry.dataset.archiveMessageKind === 'message') && latestScroll.shouldFollow();
    const anchor = Array.from(container.querySelectorAll('.archive-timeline-entry[data-archive-message-id]')).find(entry => {
      const box = entry.getBoundingClientRect(); return box.bottom > 0 && box.top < innerHeight;
    });
    const anchorKey = anchor ? entryKey(anchor) : '';
    const anchorTop = anchor?.getBoundingClientRect().top;
    const scrollTop = window.scrollY;
    if (restoreAnchorFrame !== undefined) cancelAnimationFrame(restoreAnchorFrame);
    else previousOverflowAnchor = root.style.overflowAnchor;
    root.style.overflowAnchor = 'none';
    initialPositionPending = false;
    const mounted = [];
    const updateReactions = (article, source) => {
      article.querySelector('.reactions')?.remove();
      const chips = source.querySelector('.reactions');
      if (chips) article.insertBefore(document.importNode(chips, true), article.querySelector('[data-archive-delivery]'));
    };
    let focusReplacement;
    for (const item of replaced) {
      const oldArticle = item.existing.querySelector('.message');
      if (oldArticle && message.type === 'operator-refresh-row' && message.action === 'react') {
        updateReactions(oldArticle, item.source);
        interaction.enhance(item.existing);
        continue;
      }
      const entry = adopt(item.source);
      const oldBody = item.existing.querySelector('.message > .body');
      const newBody = entry.querySelector('.message > .body');
      // Keep a playing media element connected while patching its caption and metadata.
      const mediaKeys = node => [...node.querySelectorAll('[data-archive-media-id]')].map(media => media.dataset.archiveMediaId).join(',');
      if (oldBody && newBody && oldBody.querySelector('audio,video') && mediaKeys(oldBody) === mediaKeys(newBody)) {
        const oldBlocks = [...oldBody.childNodes];
        const newBlocks = [...newBody.childNodes];
        const oldPlayer = oldBlocks.find(block => block instanceof Element && block.querySelector('audio,video'));
        const newPlayer = newBlocks.find(block => block instanceof Element && block.querySelector('audio,video'));
        if (oldPlayer && newPlayer && mediaKeys(oldPlayer) === mediaKeys(newPlayer)) {
          for (const block of oldBlocks) if (block !== oldPlayer) block.remove();
          for (const block of newBlocks.slice(0, newBlocks.indexOf(newPlayer))) oldPlayer.before(block);
          oldPlayer.after(...newBlocks.slice(newBlocks.indexOf(newPlayer) + 1));
          updateReactions(oldArticle, entry);
          item.existing.dataset.archiveCopyText = entry.dataset.archiveCopyText;
          interaction.enhance(item.existing);
          continue;
        }
      }
      entry.dataset.archiveIndex = item.existing.dataset.archiveIndex || entry.dataset.archiveIndex;
      matchPending(entry);
      const hadFocus = item.existing.contains(document.activeElement);
      unwatchImages(item.existing);
      item.existing.replaceWith(entry);
      if (hadFocus) focusReplacement = entry;
      if (latestLiveEntry === item.existing) latestLiveEntry = entry;
      const index = entries.indexOf(item.existing);
      if (index >= 0) entries[index] = entry;
      knownEntries.add(entryKey(entry));
      interaction.replaceSelected(item.existing.dataset.archiveMessageId, entry.dataset.archiveMessageId);
      mounted.push(entry);
    }
    for (const entry of removed) {
      knownEntries.delete(entryKey(entry));
      unwatchImages(entry);
      entry.remove();
      const index = entries.indexOf(entry);
      if (index >= 0) entries.splice(index, 1);
    }
    let incoming = [];
    if (added.length) {
      const direction = orderDirection();
      added.sort((a, b) => direction * entryOrder(a, b));
      for (const entry of added) {
        if (!earlier) matchPending(entry);
        insertTimelineEntry(container, entry);
        entryPages.set(entry.dataset.archiveIndex, state.page);
      }
      positionPending(container);
      entries.push(...added);
      entries.sort((a, b) => direction * entryOrder(a, b));
      incoming = earlier ? [] : added.filter(entry => entry.querySelector('.message-row.incoming'));
      if (incoming.length) {
        if (!liveDivider) {
          liveDivider = document.createElement('div'); liveDivider.className = 'day archive-live-divider';
          liveDivider.textContent = root.lang === 'pt-PT' ? 'Novas mensagens' : 'New messages';
          if (direction < 0) incoming.at(-1).after(liveDivider); else incoming[0].before(liveDivider);
        }
        latestLiveEntry = direction < 0 ? incoming[0] : incoming.at(-1);
        liveUnread = true;
      }
    }
    const refreshed = mounted.concat(added);
    importAvatarRules(parsed, refreshed);
    enhanceEntries(refreshed);
    for (const entry of refreshed) interaction.enhance(entry);
    interaction.reconcileSelection();
    const focusTarget = focusReplacement?.querySelector(interaction.selecting ? '.archive-select-message' : '.object-option input') || focusReplacement;
    focusTarget?.focus({ preventScroll: true });
    placeOpeningDivider();
    groupConversation(container);
    for (const entry of refreshed) watchImages(entry);
    if (followLatest) {
      latestScroll.scroll();
      liveUnread = false;
      stopWatchingLiveRead();
    } else {
      // Keep the same visible message at the same pixel when reading history.
      const currentAnchor = anchorKey ? entries.find(entry => entry.isConnected && entryKey(entry) === anchorKey) : anchor;
      if (currentAnchor && currentAnchor.isConnected && anchorTop !== undefined) window.scrollBy(0, currentAnchor.getBoundingClientRect().top - anchorTop);
      else window.scrollTo(0, scrollTop);
    }
    restoreAnchorFrame = requestAnimationFrame(() => {
      root.style.overflowAnchor = previousOverflowAnchor;
      restoreAnchorFrame = undefined;
    });
    reply(added.length);
    if (incoming.length) watchLiveRead();
    return true;
  };
  window.addEventListener('hashchange', () => {
    initialPositionPending = false;
    if (followChat) latestScroll.release();
    state = stateFromHash();
    render();
    const container = pages[state.page - 1]?.querySelector('.archive-message-page-entries');
    if (container && pendingNodes.size) {
      positionPending(container);
      groupConversation(container);
    }
    positionCurrentView(true);
  });
  window.addEventListener('message', event => {
    if (event.source === window && event.data === openingPositioned) openingScroll = false;
    if (!embedded || event.source !== window.parent || !event.data || typeof event.data !== 'object') return;
    const message = event.data;
    if (message.channel === pendingChannel && message.type === 'pending') { syncPending(message); return; }
    if (message.channel !== archiveChannel || message.version !== 1) return;
    if (message.type === 'host-ready') {
      // The host queues its optional opening restore immediately after host-ready.
      if (!hostedControls) {
        if (openingScroll) window.postMessage(openingPositioned, '*');
        window.parent.postMessage({ channel: archiveChannel, version: 1, type: 'earlier-ready' }, '*');
      }
      hostedControls = true;
      viewerEnabled = message.viewer === true;
      interaction.configure(message);
      if (followChat) postPending('ready');
      root.classList.add('archive-hosted-controls');
      render();
      watchImages();
      postPackSheet();
      return;
    }
    if (hostedControls && message.type === 'send-sticker-pack-result' && typeof message.messageId === 'string') {
      const button = packSendButton(message.messageId);
      const pack = button instanceof HTMLButtonElement ? button.closest('details.sticker-pack') : null;
      if ((message.result === 'sent' || message.result === 'already-sent') && pack instanceof HTMLDetailsElement) {
        clearPackSelection(pack);
      }
      if (button instanceof HTMLButtonElement) restorePackSend(button);
      if ((message.result === 'sent' || message.result === 'already-sent') && pack instanceof HTMLDetailsElement) {
        pack.open = false;
        pack.classList.remove('sticker-pack-sheet-open');
      }
      return;
    }
    if (hostedControls && interaction.receive(message, item => appendLive(item, 'refresh'))) return;
    if (hostedControls && message.type === 'insert-earlier') { appendLive(message, 'earlier'); return; }
    if (hostedControls && message.type === 'append-live') { appendLive(message); return; }
    if (hostedControls && followChat && message.type === 'composer-queued' && state.view === 'messages') {
      initialPositionPending = false;
      openingScroll = false;
      latestScroll.scroll();
      if (liveUnread) {
        liveUnread = false;
        stopWatchingLiveRead();
        window.parent.postMessage({ channel:archiveChannel, version:1, type:'live-read' }, '*');
      }
      return;
    }
    if (hostedControls && message.type === 'jump-to-live') {
      interaction.suspendEarlier();
      if (latestLiveEntry?.isConnected) {
        initialPositionPending = false;
        latestLiveEntry.scrollIntoView({ block: 'center' });
      }
      return;
    }
    if (hostedControls && message.type === 'focus-message' && typeof message.messageId === 'string') {
      const entry = entries.find(item => item.dataset.archiveMessageId === message.messageId);
      if (entry) {
        interaction.suspendEarlier();
        initialPositionPending = false;
        if (followChat) latestScroll.release();
        state = { ...state, view: 'messages' };
        render();
        entry.classList.add('archive-focused-message');
        requestAnimationFrame(() => { entry.focus({ preventScroll: true }); entry.scrollIntoView({ block: 'center' }); });
        setTimeout(() => entry.classList.remove('archive-focused-message'), 4000);
      }
      return;
    }
    if (hostedControls && message.type === 'restore-scroll' && Number.isFinite(message.scrollTop)) {
      interaction.suspendEarlier();
      initialPositionPending = false;
      if (followChat) latestScroll.release();
      const atDefault = message.scrollTop === 0 || message.scrollTop === Number.MAX_SAFE_INTEGER;
      if (openingScroll && openingDivider?.isConnected && atDefault && state.view === 'messages') {
        openingScroll = false;
        requestAnimationFrame(() => openingDivider.scrollIntoView({ block: 'center' }));
      } else {
        openingScroll = false;
        requestAnimationFrame(() => {
          if (followChat && state.view === 'messages' && message.scrollTop === (state.start === 'newest' ? 0 : Number.MAX_SAFE_INTEGER)) {
            latestScroll.scroll();
          } else window.scrollTo(0, Math.max(0, message.scrollTop));
        });
      }
      return;
    }
    if (hostedControls && (message.type === 'media-ready' || message.type === 'media-error')
      && typeof message.mediaId === 'string' && pendingMedia.has(message.mediaId)) {
      pendingMedia.delete(message.mediaId);
      const elements = Array.from(document.querySelectorAll('[data-archive-media-id]'))
        .filter(element => element.dataset.archiveMediaId === message.mediaId);
      const asset = message.blob instanceof Blob ? message.blob
        : message.buffer instanceof ArrayBuffer ? new Blob([message.buffer], { type: message.mimeType }) : undefined;
      if (message.type === 'media-ready' && asset && asset.size <= 50 * 1024 * 1024 && typeof message.mimeType === 'string'
        && ['image/avif', 'image/bmp', 'image/gif', 'image/jpeg', 'image/png', 'image/webp',
          'video/mp4', 'video/webm', 'video/ogg', 'video/mpeg', 'video/quicktime', 'video/x-m4v',
          'audio/aac', 'audio/flac', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/x-m4a', 'audio/x-wav'].includes(message.mimeType)) {
        const url = URL.createObjectURL(asset.type === message.mimeType ? asset : asset.slice(0, asset.size, message.mimeType));
        mediaUrls.set(message.mediaId, url);
        for (const element of elements) revealMedia(element, url);
      } else {
        for (const element of elements) {
          const button = element.parentElement.querySelector('[data-archive-load-media]');
          if (button) button.disabled = false;
          element.setAttribute('aria-label', root.dataset.archivePreviewUnavailable || '');
        }
      }
      if (playbackTarget?.dataset.archiveMediaId === message.mediaId) playbackTarget = undefined;
      return;
    }
    if (!hostedControls || message.type !== 'set-section'
      || (message.view !== 'messages' && message.view !== 'media')) return;
    initialPositionPending = false;
    const viewChanged = state.view !== message.view;
    if (followChat && viewChanged) latestScroll.release();
    state = { ...state, view: message.view, showAll: false };
    const hash = state.view === 'media' ? mediaHash(state.start) : messageHash(state.start, state.page);
    try {
      window.history.replaceState(null, '', hash);
    } catch { /* Sandboxed blob documents cannot navigate their opaque origin. */ }
    render();
    positionCurrentView(viewChanged);
  });
  window.addEventListener('beforeprint', () => root.classList.add('archive-printing'));
  window.addEventListener('afterprint', () => root.classList.remove('archive-printing'));

  root.classList.add('archive-enhanced');
  state = stateFromHash();
  render();
  if (embedded) window.parent.postMessage({ channel: archiveChannel, version: 1, type: 'ready', liveUpdates: true }, '*');
  requestAnimationFrame(() => {
    if (!initialPositionPending) return;
    if (positionOpeningUnread && openingDivider?.isConnected && state.view === 'messages') {
      interaction.suspendEarlier();
      initialPositionPending = false;
      openingDivider.scrollIntoView({ block: 'center' });
    } else positionCurrentView(false);
  });
  window.addEventListener('load', () => {
    if (!initialPositionPending) return;
    if (positionOpeningUnread && openingDivider?.isConnected && state.view === 'messages') {
      interaction.suspendEarlier();
      initialPositionPending = false;
      openingDivider.scrollIntoView({ block: 'center' });
    } else positionCurrentView(false);
  }, { once: true });
})();`;

export const CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH = createHash('sha256')
  .update(CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT, 'utf8')
  .digest('base64');

export function chatArchiveHtmlContentSecurityPolicy(input: {
  frameAncestors?: boolean | undefined;
  mediaBlobs?: boolean | undefined;
  additionalScriptHash?: string | undefined;
} = {}): string {
  return [
    "default-src 'none'",
    `img-src 'self' data:${input.mediaBlobs ? ' blob:' : ''}`,
    `media-src 'self' data:${input.mediaBlobs ? ' blob:' : ''}`,
    "style-src 'unsafe-inline'",
    `script-src 'sha256-${CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH}'${input.additionalScriptHash ? ` 'sha256-${input.additionalScriptHash}'` : ''}`,
    "script-src-attr 'none'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    ...(input.frameAncestors ? ["frame-ancestors 'none'"] : [])
  ].join('; ');
}

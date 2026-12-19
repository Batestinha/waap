export const archiveDeliveryLabels = {
  en: { sent: 'Sent', delivered: 'Delivered', read: 'Read' },
  'pt-PT': { sent: 'Enviada', delivered: 'Entregue', read: 'Lida' }
} as const;

// Runs in the sandboxed transcript and shares its timeline and scroll helpers.
export const CHAT_ARCHIVE_PENDING_FRAME_SCRIPT = `
  const pendingChannel = 'wabp.archive-pending';
  const pt = root.lang === 'pt-PT';
  const sentLabel = ${JSON.stringify({ en: archiveDeliveryLabels.en.sent, 'pt-PT': archiveDeliveryLabels['pt-PT'].sent })}[pt ? 'pt-PT' : 'en'];
  const pendingLabels = pt ? {
    sending: 'A enviar', offline: 'A aguardar pelo bot offline', restarting: 'A aguardar pelo reinício do bot',
    failed: 'Falha no envio', retry: 'Tentar novamente', dismiss: 'Dispensar', quote: 'Mensagem citada', sender: 'Esta conta',
    media: 'Anexo', document: 'Documento', voice: 'Mensagem de voz', poll: 'Sondagem', contacts: 'Contactos',
    album: 'Álbum', sticker: 'Autocolante', 'sticker-pack': 'Pacote de autocolantes', event: 'Evento', location: 'Localização'
  } : {
    sending: 'Sending', offline: 'Waiting for the bot to come online', restarting: 'Waiting for the bot to restart',
    failed: 'Send failed', retry: 'Retry', dismiss: 'Dismiss', quote: 'Quoted message', sender: 'This account',
    media: 'Attachment', document: 'Document', voice: 'Voice message', poll: 'Poll', contacts: 'Contacts',
    album: 'Album', sticker: 'Sticker', 'sticker-pack': 'Sticker pack', event: 'Event', location: 'Location'
  };
  const pendingRows = new Map();
  const pendingNodes = new Map();
  const matchedRequests = new Set();
  let pendingBot = 'ready';
  let pendingTimer;
  let lastPendingSender;
  const postPending = (type, requestId) => window.parent.postMessage({ channel: pendingChannel, type, requestId }, '*');
  const reportMatch = row => {
    // The first album item hides the preview while the client keeps polling for the outcome.
    if (row.kind !== 'album' || row.status === 'sent') postPending('match', row.requestId);
  };
  const stanzaKey = id => typeof id === 'string' ? /^(?:true|false)_[^_]+_([^_]+)(?:_|$)/.exec(id)?.[1] || id : undefined;
  const matchPending = entry => {
    if (!pendingRows.size || !entry.dataset.archiveMenuContext) return;
    const context = JSON.parse(entry.dataset.archiveMenuContext);
    if (!context.fromMe) return;
    for (const [id, row] of pendingRows) {
      if (row.kind === 'album' && row.status === 'failed') continue;
      if (id !== context.requestId && (!row.providerMessageId ||
          (row.providerMessageId !== context.providerMessageId && stanzaKey(row.providerMessageId) !== context.providerKey))) continue;
      const delivery = entry.querySelector('[data-archive-delivery][hidden]');
      if (delivery) {
        delivery.dataset.status = 'sent';
        delivery.setAttribute('aria-label', sentLabel);
        delivery.hidden = false;
      }
      pendingRows.delete(id);
      pendingNodes.get(id)?.remove();
      pendingNodes.delete(id);
      matchedRequests.add(id);
      reportMatch(row);
    }
  };
  const pendingElement = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const appendPendingHtml = (target, html) => {
    // Open the body explicitly so the parser keeps leading whitespace.
    const parsed = new DOMParser().parseFromString('<body>' + html, 'text/html');
    for (const node of parsed.body.childNodes) target.append(document.importNode(node, true));
  };
  const pendingSender = sender => {
    const own = entries.reduce((latest, entry) => entry.dataset.archiveSpeaker === 'own' &&
      (!latest || Number(entry.dataset.archiveTimestamp) > Number(latest.dataset.archiveTimestamp)) ? entry : latest, undefined);
    const name = own?.querySelector('.author')?.textContent || sender?.name || pendingLabels.sender;
    const renderedAvatar = own?.querySelector('.avatar');
    let avatar;
    if (renderedAvatar) avatar = renderedAvatar.cloneNode(true);
    else {
      avatar = pendingElement('span', 'avatar avatar-fallback', Array.from(name.trim())[0]?.toLocaleUpperCase() ?? '?');
      avatar.setAttribute('aria-label', name);
      if (typeof sender?.avatarDataUrl === 'string' && pendingAvatarUrl.test(sender.avatarDataUrl)) {
        avatar.className = 'avatar avatar-image';
        avatar.setAttribute('role', 'img');
        const image = pendingElement('img', 'archive-live-avatar');
        image.alt = '';
        image.src = sender.avatarDataUrl;
        avatar.replaceChildren(image);
      }
    }
    return { name, avatar };
  };
  const paintPending = (entry, row, sender) => {
    entry.dataset.archivePendingStatus = row.status;
    const date = new Date(row.createdAt);
    const day = date.toISOString().slice(0, 10);
    entry.dataset.archiveDay = day;
    entry.dataset.archiveTimestamp = String(row.createdAt);
    entry.dataset.archiveSpeaker = 'own';
    const separator = pendingElement('div', 'day', day);
    const message = pendingElement('div', 'message-row outgoing');
    const bubble = pendingElement('article', 'message');
    const header = pendingElement('div', 'message-head');
    const time = pendingElement('time', '', clock.format(date));
    time.dateTime = date.toISOString();
    header.append(pendingElement('span', 'author', sender.name), time);
    bubble.append(header);
    if (row.quote) {
      const quote = pendingElement('div', 'quote');
      quote.append(pendingElement('div', 'quote-author', row.quote.author || pendingLabels.quote));
      if (row.quote.textHtml) {
        const text = pendingElement('div', 'quote-text');
        appendPendingHtml(text, row.quote.textHtml);
        quote.append(text);
      }
      bubble.append(quote);
    }
    const body = pendingElement('div', 'body');
    if (row.kind !== 'text') body.append(pendingElement('div', 'message-kind',
      Object.hasOwn(pendingLabels, row.kind) ? pendingLabels[row.kind] : pendingLabels.media));
    appendPendingHtml(body, row.textHtml);
    bubble.append(body);
    const status = pendingElement('div', 'archive-pending-status');
    status.setAttribute('role', 'status');
    if (row.status === 'failed') {
      status.append(pendingElement('strong', '', pendingLabels.failed));
      if (row.reason) status.append(pendingElement('span', '', row.reason));
      const actions = pendingElement('div', 'archive-pending-actions');
      for (const action of row.canRetry ? ['retry', 'dismiss'] : ['dismiss']) {
        const button = pendingElement('button', '', pendingLabels[action]);
        button.type = 'button';
        button.addEventListener('click', () => postPending(action, row.requestId));
        actions.append(button);
      }
      status.append(actions);
      bubble.append(status);
    } else {
      const sent = row.status === 'sent';
      const tick = pendingElement('span', sent ? 'archive-delivery' : 'archive-delivery archive-pending-clock');
      if (sent) tick.dataset.status = 'sent';
      tick.setAttribute('role', 'img');
      tick.setAttribute('aria-label', sent ? sentLabel : pendingLabels.sending);
      bubble.append(tick);
    }
    message.append(bubble, sender.avatar.cloneNode(true));
    entry.replaceChildren(separator, message);
    arrangeConversationRow(entry, bubble);
    if (row.status === 'pending') {
      status.classList.add('archive-pending-wait');
      bubble.after(status);
    }
  };
  const updatePendingWaiting = () => {
    clearTimeout(pendingTimer);
    const now = Date.now();
    let next = Infinity;
    for (const [id, row] of pendingRows) {
      const hint = pendingNodes.get(id)?.querySelector('.archive-pending-wait');
      if (!hint) continue;
      const wait = row.createdAt + 3000 - now;
      const reason = pendingBot !== 'ready' && row.status === 'pending' ? pendingLabels[pendingBot] : '';
      const text = wait <= 0 ? reason : '';
      if (hint.textContent !== text) hint.textContent = text;
      if (reason && wait > 0) next = Math.min(next, wait);
    }
    if (Number.isFinite(next)) pendingTimer = setTimeout(updatePendingWaiting, next);
  };
  const positionPending = container => {
    for (const node of pendingNodes.values()) if (node.parentElement !== container) insertTimelineEntry(container, node);
  };
  const syncPending = message => {
    if (!followChat || !Array.isArray(message.rows) || message.rows.length > 200) return;
    const container = pages[state.page - 1]?.querySelector('.archive-message-page-entries');
    if (!container) return;
    const follow = latestScroll.shouldFollow();
    pendingBot = ['offline', 'restarting'].includes(message.bot) ? message.bot : 'ready';
    pendingRows.clear();
    for (const row of message.rows) {
      if (row && typeof row.requestId === 'string' && Number.isFinite(row.createdAt) && Math.abs(row.createdAt) <= 8.64e15
          && typeof row.textHtml === 'string' && row.textHtml.length <= 100000 && ['pending', 'sent', 'failed'].includes(row.status)) {
        if (matchedRequests.has(row.requestId) && !(row.kind === 'album' && row.status === 'failed')) reportMatch(row);
        else pendingRows.set(row.requestId, row);
      }
    }
    for (const entry of entries) matchPending(entry);
    for (const [id, node] of pendingNodes) {
      if (pendingRows.has(id)) continue;
      node.remove();
      pendingNodes.delete(id);
    }
    const sender = pendingRows.size ? pendingSender(message.sender) : undefined;
    const senderChanged = sender?.name !== lastPendingSender?.name ||
      sender?.avatar.isEqualNode(lastPendingSender?.avatar ?? null) === false;
    lastPendingSender = sender;
    for (const [id, row] of pendingRows) {
      let node = pendingNodes.get(id);
      if (!node) {
        node = pendingElement('div', 'archive-timeline-entry');
        node.dataset.archivePending = id;
        pendingNodes.set(id, node);
      }
      const fingerprint = JSON.stringify(row);
      if (senderChanged || node.dataset.archivePendingPreview !== fingerprint) {
        const previousTimestamp = node.dataset.archiveTimestamp;
        paintPending(node, row, sender);
        if (previousTimestamp && previousTimestamp !== node.dataset.archiveTimestamp) insertTimelineEntry(container, node);
        node.dataset.archivePendingPreview = fingerprint;
      }
    }
    positionPending(container);
    updatePendingWaiting();
    groupConversation(container);
    if (follow) latestScroll.scroll();
  };
`;

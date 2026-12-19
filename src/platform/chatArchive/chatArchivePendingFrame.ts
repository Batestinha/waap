// Runs in the sandboxed transcript and shares its timeline and scroll helpers.
export const CHAT_ARCHIVE_PENDING_FRAME_SCRIPT = `
  const pendingChannel = 'wabp.archive-pending';
  const pt = root.lang === 'pt-PT';
  const pendingLabels = pt ? {
    sending: 'A enviar', offline: 'A aguardar pelo bot offline', restarting: 'A aguardar pelo reinício do bot',
    failed: 'Falha no envio', retry: 'Tentar novamente', dismiss: 'Dispensar', quote: 'Mensagem citada',
    media: 'Anexo', document: 'Documento', voice: 'Mensagem de voz', poll: 'Sondagem', contacts: 'Contactos',
    album: 'Álbum', sticker: 'Autocolante', 'sticker-pack': 'Pacote de autocolantes', event: 'Evento', location: 'Localização'
  } : {
    sending: 'Sending', offline: 'Waiting for the bot to come online', restarting: 'Waiting for the bot to restart',
    failed: 'Send failed', retry: 'Retry', dismiss: 'Dismiss', quote: 'Quoted message',
    media: 'Attachment', document: 'Document', voice: 'Voice message', poll: 'Poll', contacts: 'Contacts',
    album: 'Album', sticker: 'Sticker', 'sticker-pack': 'Sticker pack', event: 'Event', location: 'Location'
  };
  const pendingRows = new Map();
  const pendingNodes = new Map();
  const matchedRequests = new Set();
  let pendingBot = 'ready';
  let pendingTimer;
  const postPending = (type, requestId) => window.parent.postMessage({ channel: pendingChannel, type, requestId }, '*');
  const stanzaKey = id => typeof id === 'string' ? /^(?:true|false)_[^_]+_([^_]+)(?:_|$)/.exec(id)?.[1] || id : undefined;
  const matchPending = entry => {
    if (!pendingRows.size || !entry.dataset.archiveMenuContext) return;
    const context = JSON.parse(entry.dataset.archiveMenuContext);
    if (!context.fromMe) return;
    for (const [id, row] of pendingRows) {
      if (id !== context.requestId && (!row.providerMessageId ||
          (row.providerMessageId !== context.providerMessageId && stanzaKey(row.providerMessageId) !== context.providerKey))) continue;
      pendingRows.delete(id);
      pendingNodes.get(id)?.remove();
      pendingNodes.delete(id);
      matchedRequests.add(id);
      postPending('match', id);
    }
  };
  const pendingElement = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const paintPending = (entry, row) => {
    entry.dataset.archivePendingStatus = row.status;
    const date = new Date(row.createdAt);
    const day = date.toISOString().slice(0, 10);
    entry.dataset.archiveDay = day;
    entry.dataset.archiveTimestamp = String(row.createdAt);
    const separator = pendingElement('div', 'day', day);
    const message = pendingElement('div', 'message-row outgoing');
    const bubble = pendingElement('article', 'message');
    const header = pendingElement('div', 'message-head');
    const time = pendingElement('time', '', clock.format(date));
    time.dateTime = date.toISOString();
    header.append(time);
    bubble.append(header);
    if (row.quote) {
      const quote = pendingElement('div', 'quote');
      quote.append(pendingElement('div', 'quote-author', row.quote.author || pendingLabels.quote));
      if (row.quote.textHtml) {
        const text = pendingElement('div', 'quote-text');
        text.innerHTML = row.quote.textHtml;
        quote.append(text);
      }
      bubble.append(quote);
    }
    const body = pendingElement('div', 'body');
    if (row.kind !== 'text') body.append(pendingElement('div', 'message-kind',
      Object.hasOwn(pendingLabels, row.kind) ? pendingLabels[row.kind] : pendingLabels.media));
    const text = pendingElement('div');
    text.innerHTML = row.textHtml;
    body.append(text);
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
    } else {
      const clockIcon = pendingElement('span', 'archive-pending-clock');
      clockIcon.setAttribute('role', 'img');
      clockIcon.setAttribute('aria-label', pendingLabels.sending);
      status.append(clockIcon, pendingElement('span', 'archive-pending-wait'));
    }
    bubble.append(status);
    message.append(bubble);
    entry.replaceChildren(separator, message);
    arrangeConversationRow(entry, bubble);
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
    const nodes = [...pendingRows.keys()].map(id => pendingNodes.get(id)).filter(Boolean);
    if (orderDirection() < 0) container.prepend(...nodes.reverse());
    else container.append(...nodes);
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
        if (matchedRequests.has(row.requestId)) postPending('match', row.requestId);
        else pendingRows.set(row.requestId, row);
      }
    }
    for (const entry of entries) matchPending(entry);
    for (const [id, node] of pendingNodes) {
      if (pendingRows.has(id)) continue;
      node.remove();
      pendingNodes.delete(id);
    }
    for (const [id, row] of pendingRows) {
      let node = pendingNodes.get(id);
      if (!node) {
        node = pendingElement('div', 'archive-timeline-entry');
        node.dataset.archivePending = id;
        pendingNodes.set(id, node);
      }
      const fingerprint = JSON.stringify(row);
      if (node.dataset.archivePendingPreview !== fingerprint) {
        paintPending(node, row);
        node.dataset.archivePendingPreview = fingerprint;
      }
    }
    const ordered = [...pendingRows.keys()].map(id => pendingNodes.get(id));
    const existing = [...container.querySelectorAll(':scope > [data-archive-pending]')];
    const expected = orderDirection() < 0 ? [...ordered].reverse() : ordered;
    if (existing.length !== expected.length || existing.some((node, index) => node !== expected[index])) {
      if (orderDirection() < 0) container.prepend(...expected);
      else container.append(...expected);
    }
    updatePendingWaiting();
    groupConversation(container);
    if (follow) latestScroll.scroll();
  };
`;

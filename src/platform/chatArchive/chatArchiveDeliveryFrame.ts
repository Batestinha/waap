import { createHash } from 'node:crypto';
import { ARCHIVE_AVATAR_DATA_URL } from './chatArchiveHtmlEnhancement';
import { archiveDeliveryLabels } from './chatArchivePendingFrame';

// Runs only inside the operator transcript's sandboxed frame.
export const ARCHIVE_DELIVERY_FRAME_SCRIPT = `(() => {
  const labels = ${JSON.stringify(archiveDeliveryLabels)}[document.documentElement.lang === 'pt-PT' ? 'pt-PT' : 'en'];
  const channel = 'wabp.archive-delivery';
  const ticks = () => [...document.querySelectorAll('[data-archive-delivery]')];
  const marks = () => [...document.querySelectorAll('[data-archive-marks]')];
  let expiryTimer;
  const expirePins = () => {
    clearTimeout(expiryTimer);
    const now = Date.now();
    let next = Infinity;
    for (const mark of marks()) {
      const pin = mark.querySelector('[data-archive-pin]');
      if (!pin) continue;
      const expiry = Date.parse(pin.dataset.archivePin);
      pin.hidden = !(expiry > now);
      if (!pin.hidden) next = Math.min(next, expiry);
    }
    if (next < Infinity) expiryTimer = setTimeout(expirePins, Math.min(next - now, 2147483647));
  };
  expirePins();
  let latestRequest = 0;
  let latestAvatarRequest = 0;
  const pictureUrl = ${ARCHIVE_AVATAR_DATA_URL};
  const avatars = () => [...document.querySelectorAll('[data-archive-avatar-key]')];
  window.addEventListener('message', event => {
    const message = event.data;
    if (event.source !== window.parent || message?.channel !== channel || !Number.isSafeInteger(message.requestId)) return;
    if (message.type === 'request-avatars') {
      latestAvatarRequest = message.requestId;
      const ids = [...new Set(avatars().flatMap(node => {
        const entry = node.closest('[data-archive-message-kind="message"]');
        return entry?.dataset.archiveMessageId ? [entry.dataset.archiveMessageId] : [];
      }))];
      for (let offset = 0; offset < ids.length; offset += 100) {
        window.parent.postMessage({ channel, type: 'avatar-messages', requestId: latestAvatarRequest, ids: ids.slice(offset, offset + 100) }, '*');
      }
    }
    if (message.type === 'patch-avatars' && message.requestId === latestAvatarRequest && message.avatars) {
      for (const avatar of avatars()) {
        const key = avatar.dataset.archiveAvatarKey;
        if (!Object.hasOwn(message.avatars, key)) continue;
        const source = message.avatars[key];
        if (source !== null && (typeof source !== 'string' || !pictureUrl.test(source))) continue;
        for (const name of [...avatar.classList]) if (name.startsWith('archive-avatar-')) avatar.classList.remove(name);
        avatar.classList.toggle('avatar-image', source !== null);
        avatar.classList.toggle('avatar-fallback', source === null);
        avatar.textContent = source === null ? avatar.dataset.archiveAvatarInitial : '';
        if (source !== null) {
          const image = document.createElement('img');
          image.alt = '';
          image.className = 'archive-live-avatar';
          image.src = source;
          avatar.append(image);
        }
      }
    }
    if (message.type === 'request') {
      latestRequest = message.requestId;
      const markedRows = marks();
      const ids = [...new Set([...ticks().map(node => node.dataset.archiveDelivery),
        ...markedRows.map(node => node.dataset.archiveMarks)])];
      for (let offset = 0; offset < ids.length; offset += 200) {
        window.parent.postMessage({ channel, type: 'messages', requestId: latestRequest, ids: ids.slice(offset, offset + 200), ...(markedRows.length ? { includeMarks: true } : {}) }, '*');
      }
    }
    if (message.type === 'patch' && message.requestId === latestRequest && message.marks) {
      for (const mark of marks()) {
        const id = mark.dataset.archiveMarks;
        if (!Object.hasOwn(message.marks, id)) continue;
        const state = message.marks[id];
        const star = mark.querySelector('[data-archive-star]');
        const pin = mark.querySelector('[data-archive-pin]');
        if (star) star.hidden = state.starred !== true;
        if (pin) pin.dataset.archivePin = typeof state.pinExpiresAt === 'string' ? state.pinExpiresAt : '';
        const choices = message.pollSelections?.[id];
        if (!Array.isArray(choices)) continue;
        const options = mark.closest('.message')?.querySelectorAll('[data-archive-poll-option-key]') ?? [];
        for (const option of options) {
          option.dataset.archivePollSelected = String(choices.some(choice => choice && (
            (choice.id && choice.id === option.dataset.archivePollOptionKey) ||
            (choice.name && choice.name.trim().toLowerCase() === option.dataset.archivePollOptionName.trim().toLowerCase()) ||
            (choice.ordinal !== undefined && String(choice.ordinal) === option.dataset.archivePollOptionOrdinal)
          )));
        }
      }
      expirePins();
    }
    if (message.type === 'patch' && message.requestId === latestRequest && message.delivery) {
      for (const tick of ticks()) {
        const status = message.delivery[tick.dataset.archiveDelivery];
        if (!Object.hasOwn(labels, status) || tick.dataset.status === status) continue;
        tick.dataset.status = status;
        tick.setAttribute('aria-label', labels[status]);
        tick.hidden = false;
      }
    }
  });
})();`;
export const ARCHIVE_DELIVERY_FRAME_HASH = createHash('sha256').update(ARCHIVE_DELIVERY_FRAME_SCRIPT).digest('base64');

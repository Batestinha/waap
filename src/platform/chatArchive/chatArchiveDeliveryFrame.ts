import { createHash } from 'node:crypto';

export const archiveDeliveryLabels = {
  en: { sent: 'Sent', delivered: 'Delivered', read: 'Read' },
  'pt-PT': { sent: 'Enviada', delivered: 'Entregue', read: 'Lida' }
} as const;

// Runs only inside the operator transcript's sandboxed frame.
export const ARCHIVE_DELIVERY_FRAME_SCRIPT = `(() => {
  const labels = ${JSON.stringify(archiveDeliveryLabels)}[document.documentElement.lang === 'pt-PT' ? 'pt-PT' : 'en'];
  const channel = 'wabp.archive-delivery';
  const ticks = () => [...document.querySelectorAll('[data-archive-delivery]')];
  let latestRequest = 0;
  window.addEventListener('message', event => {
    const message = event.data;
    if (event.source !== window.parent || message?.channel !== channel || !Number.isSafeInteger(message.requestId)) return;
    if (message.type === 'request') {
      latestRequest = message.requestId;
      const ids = [...new Set(ticks().map(node => node.dataset.archiveDelivery))];
      for (let offset = 0; offset < ids.length; offset += 200) {
        window.parent.postMessage({ channel, type: 'messages', requestId: latestRequest, ids: ids.slice(offset, offset + 200) }, '*');
      }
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

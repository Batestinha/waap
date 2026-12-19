import { api, withQueryParams } from '../../api/client';
import type { SendVoice } from './voiceRecorder';

export function waitForDeliveryCheck(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 2500);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export function prepareVoiceSend(target: { runtimeBindingId: string; chatId: string },
  quote: { quotedMessageId?: string; quotedChatId?: string }, pt: boolean): SendVoice {
  let attachmentId: string | undefined;
  const requestId = crypto.randomUUID();
  let outboxId: string | undefined;
  let retryFailedVoice = false;
  return async (audio, signal, queued, viewOnce) => {
    if (!attachmentId) {
      const { id } = await api<{ id: string }>(withQueryParams('/api/v1/whatsapp/attachments', {
        runtimeBindingId: target.runtimeBindingId, filename: 'voice-recording', mimeType: audio.type.split(';')[0]!, voice: 'true'
      }), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: audio, signal });
      attachmentId = id;
    }
    if (!outboxId || retryFailedVoice) {
      const result = await api<{ outboxId: string }>('/api/v1/whatsapp/messages', {
        method: 'POST', bodyJson: {
          ...target, requestId, content: { kind: 'media', attachmentId, voice: true, ...(viewOnce ? { viewOnce } : {}), ...quote },
          ...(retryFailedVoice ? { retryFailedVoice: true } : {})
        }, signal
      });
      outboxId = result.outboxId;
      if (!outboxId) throw new Error(pt ? 'Não foi possível confirmar o envio.' : 'Could not confirm the send.');
      retryFailedVoice = false;
    }
    queued();
    const path = withQueryParams('/api/v1/whatsapp/delivery', { ...target, outboxId });
    while (!signal.aborted) {
      const rows = await api<Array<{ id: string; status: string; lastError: string | null }>>(path, { signal });
      const row = rows.find(item => item.id === outboxId);
      if (!row) throw new Error(pt ? 'Não foi possível confirmar a entrega.' : 'Could not confirm delivery.');
      if (row.status === 'SENT') return;
      if (row.status === 'FAILED') {
        retryFailedVoice = true;
        throw new Error(row.lastError || (pt ? 'Não foi possível enviar a mensagem de voz.' : 'Could not send the voice message.'));
      }
      await waitForDeliveryCheck(signal);
    }
    signal.throwIfAborted();
  };
}

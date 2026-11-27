import type { ServerResponse } from 'node:http';

export type WhatsAppWebStreamEvent = 'connection' | 'integration' | 'display' | 'status' | 'frame' | 'error' | 'heartbeat' | 'clipboard';

/** One socket write plus the latest frame/status: slow viewers cannot accumulate
 * stale JPEGs. Serialize only when writable, so dropped frames cost no JSON copy.
 */
export function createWhatsAppWebStream(raw: Pick<ServerResponse, 'write' | 'on' | 'off' | 'destroyed' | 'writableEnded'>) {
  const pending = new Map<WhatsAppWebStreamEvent, unknown>();
  let blocked = false;
  let closed = false;
  const flush = () => {
    if (closed || blocked || raw.destroyed || raw.writableEnded) return;
    for (const [event, data] of pending) {
      pending.delete(event);
      if (!raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) {
        blocked = true;
        break;
      }
    }
  };
  const drain = () => { blocked = false; flush(); };
  const close = () => {
    closed = true;
    pending.clear();
    raw.off('drain', drain);
    raw.off('close', close);
    raw.off('error', close);
  };
  raw.on('drain', drain);
  raw.on('close', close);
  raw.on('error', close);
  return {
    send(event: WhatsAppWebStreamEvent, data: unknown): void {
      if (closed || raw.destroyed || raw.writableEnded || (blocked && event === 'heartbeat')) return;
      pending.set(event, data);
      flush();
    },
    close
  };
}

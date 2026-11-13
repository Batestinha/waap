import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createWhatsAppWebStream } from '../src/platform/operatorConsole/whatsappWebStream';

describe('WhatsApp Web slow viewers', () => {
  it('retains only the latest frame and status until the socket drains', () => {
    const raw = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, write: vi.fn().mockReturnValue(false) });
    const stream = createWhatsAppWebStream(raw as never);
    stream.send('frame', { seq: 1 });
    for (let seq = 2; seq <= 1000; seq++) {
      stream.send('frame', { seq });
      stream.send('status', { seq });
      stream.send('heartbeat', { seq });
    }
    expect(raw.write).toHaveBeenCalledTimes(1);
    raw.write.mockReturnValue(true);
    raw.emit('drain');
    expect(raw.write.mock.calls.map(c => c[0])).toEqual([
      'event: frame\ndata: {"seq":1}\n\n',
      'event: frame\ndata: {"seq":1000}\n\n',
      'event: status\ndata: {"seq":1000}\n\n'
    ]);
    stream.close();
    expect(raw.listenerCount('drain')).toBe(0);
  });

  it('honors repeated backpressure and drops pending data/listeners on disconnect', () => {
    const raw = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, write: vi.fn().mockReturnValue(false) });
    const stream = createWhatsAppWebStream(raw as never);
    stream.send('frame', { seq: 1 });
    stream.send('frame', { seq: 2 });
    stream.send('error', { message: 'disconnected' });
    raw.emit('drain');
    expect(raw.write).toHaveBeenCalledTimes(2);
    raw.emit('close');
    raw.emit('drain');
    stream.send('frame', { seq: 3 });
    expect(raw.write).toHaveBeenCalledTimes(2);
    expect(raw.listenerCount('drain')).toBe(0);
    expect(raw.listenerCount('close')).toBe(0);
  });
});

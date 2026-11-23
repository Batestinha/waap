import { describe, expect, it, vi } from 'vitest';
import { RemoteCommands } from '../src/platform/operatorConsole/client/src/pages/whatsappWeb/remoteCommands';
import { RemoteTouch, type RemoteTouchEvent } from '../src/platform/operatorConsole/client/src/pages/whatsappWeb/remoteTouch';

const point = { x: 100, y: 600 };
function delayedSender() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sent: RemoteTouchEvent[] = [];
  const send = vi.fn(async (event: RemoteTouchEvent) => { sent.push(event); if (sent.length === 1) await held; });
  return { touch: new RemoteTouch(send), send, sent, release };
}

describe('mobile touch transport', () => {
  it('keeps one active request and the latest motion, then releases at the original finger time', async () => {
    const { touch, sent, release } = delayedSender();
    expect(touch.start(point)).toBe(true);
    for (let i = 1; i <= 1000; i++) touch.move({ x: 100, y: 600 - i / 2 }, i);
    touch.end(1010);
    expect(sent).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent.map(e => e.type)).toEqual(['start', 'move', 'end']);
    expect(sent[1]).toMatchObject({ y: 101, elapsed: 998 });
    expect(sent[2]).toMatchObject({ elapsed: 1010, samples: [{x:100,y:100.5,elapsed:999},{x:100,y:100,elapsed:1000}] });
  });

  it('delivers the final held position when the finger rests, without leaving a timer after cancel', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn().mockResolvedValue(undefined);
      const touch = new RemoteTouch(send);
      touch.start(point);
      await vi.advanceTimersByTimeAsync(1);
      touch.move({x:100,y:400},20);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(50);
      expect(send.mock.calls.at(-1)?.[0]).toMatchObject({type:'move',y:400});
      touch.move({x:100,y:350},80);
      touch.cancel();
      await vi.advanceTimersByTimeAsync(100);
      expect(send.mock.calls.map(c => c[0].type)).toEqual(['start','move','cancel']);
    } finally { vi.useRealTimers(); }
  });

  it('preserves consecutive tap boundaries but bounds repeated taps on a blocked connection', async () => {
    const { touch, sent, release } = delayedSender();
    touch.start(point); touch.end(50);
    expect(touch.start(point)).toBe(true); touch.end(60);
    for (let i = 0; i < 1000; i++) { expect(touch.start(point)).toBe(false); touch.end(70); }
    release();
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    expect(sent.map(e => e.type)).toEqual(['start', 'end', 'start', 'end']);
  });

  it('cancels pending movement on loss of control and recovers after a rejected request', async () => {
    const { touch, sent, release } = delayedSender();
    touch.start(point); touch.move({ x: 100, y: 200 }, 50); touch.end(60);
    touch.cancel();
    expect(touch.start(point)).toBe(false);
    release();
    await vi.waitFor(() => expect(sent.map(e => e.type)).toEqual(['start', 'cancel']));
    const send = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue(undefined);
    const next = new RemoteTouch(send);
    next.start(point); next.move(point, 30); next.end(50);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]?.[0].type).toBe('cancel');
    expect(next.start(point)).toBe(true);
  });
});


describe('ordered keyboard commands', () => {
  it('bounds hover traffic without losing clicks or pressed-button movement', async () => {
    let release!: () => void;
    const send = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; })).mockResolvedValue(undefined);
    const failure = vi.fn(), queue = new RemoteCommands(send, failure);
    queue.enqueue([{kind:'mouse',type:'move',buttons:0,x:0,y:0}]);
    for (let x=1;x<=1000;x++) queue.enqueue([{kind:'mouse',type:'move',buttons:0,x,y:10}]);
    queue.enqueue([{kind:'mouse',type:'down',buttons:1,x:1000,y:10}]);
    for (const x of [1001,1002]) queue.enqueue([{kind:'mouse',type:'move',buttons:1,x,y:10}]);
    queue.enqueue([{kind:'mouse',type:'up',buttons:0,x:1002,y:10}]);
    expect(failure).not.toHaveBeenCalled(); release();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(6));
    expect(send.mock.calls.map(call=>call[0].x)).toEqual([0,1000,1000,1001,1002,1002]);
    expect(send.mock.calls.map(call=>call[0].type)).toEqual(['move','move','down','move','move','up']);
  });
  it('bounds a stalled sender without leaving Interact, and still releases the key', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn().mockImplementationOnce(() => held).mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const queue = new RemoteCommands(send, onFailure);
    queue.enqueue([{kind:'key',type:'down',key:'Enter'}, {kind:'key',type:'up',key:'Enter'}]);
    for (let i = 0; i < 1000; i++) queue.enqueue([{kind:'key',type:'down',key:'ArrowLeft'}]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(34));
    expect(send.mock.calls[1]?.[0]).toMatchObject({type:'up'});
    expect(send.mock.calls.filter(call => call[0].key === 'ArrowLeft')).toHaveLength(32);
    queue.enqueue([{kind:'insertText',text:'retry'}]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(35));
    expect(send.mock.calls[34]?.[0]).toMatchObject({text:'retry'});
  });

  it('preserves fast typing and editing order while coalescing only adjacent text', async () => {
    let release!: () => void;
    const send = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; })).mockResolvedValue(undefined);
    const failure = vi.fn();
    const queue = new RemoteCommands(send, failure);
    queue.enqueue([{kind:'mouse',type:'down'}]);
    const text = 'WABP viewer · café 🧪';
    for (const char of text) queue.enqueue([{kind:'insertText',text:char}]);
    queue.enqueue([{kind:'key',type:'down',key:'ArrowLeft'}, {kind:'key',type:'up',key:'ArrowLeft'}]);
    queue.enqueue([{kind:'insertText',text:' edited'}]);
    expect(failure).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(5));
    expect(send.mock.calls.map(call => call[0])).toEqual([
      {kind:'mouse',type:'down'}, {kind:'insertText',text},
      {kind:'key',type:'down',key:'ArrowLeft'}, {kind:'key',type:'up',key:'ArrowLeft'},
      {kind:'insertText',text:' edited'}
    ]);
  });

  it('still releases a key when the down response fails and stays interactive', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('connection')).mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const queue = new RemoteCommands(send, onFailure);
    queue.enqueue([{kind:'key',type:'down',key:'Backspace'}, {kind:'key',type:'up',key:'Backspace'}]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(onFailure).not.toHaveBeenCalled();
    expect(send.mock.calls.map(c => c[0].type)).toEqual(['down','up']);
    queue.enqueue([{kind:'insertText',text:'still here'}]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send.mock.calls[2]?.[0]).toMatchObject({text:'still here'});
  });
});

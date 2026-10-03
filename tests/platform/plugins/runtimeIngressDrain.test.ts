import { describe, expect, it, vi } from 'vitest';
import { RuntimeIngressDrain } from '../../../src/platform/pluginRuntime/runtime/runtimeIngressDrain';
import { TransportIngressClosedError } from '../../../src/platform/transport/transportErrors';

describe('RuntimeIngressDrain', () => {
  it('reports when message handling never entered the gate', async () => {
    const ingress = new RuntimeIngressDrain(false);
    const onMessage = vi.fn();
    const handlers = ingress.wrap({ onMessage });
    await expect(handlers.onMessage?.({} as never)).rejects.toBeInstanceOf(TransportIngressClosedError);
    expect(onMessage).not.toHaveBeenCalled();
  });
  it('keeps startup callbacks fenced until explicitly opened', async () => {
    const ready = vi.fn(async () => undefined);
    const ingress = new RuntimeIngressDrain(false);
    const handlers = ingress.wrap({ onReady: ready });

    await handlers.onReady?.('351900000001@c.us');
    expect(ready).not.toHaveBeenCalled();

    ingress.open();
    await handlers.onReady?.('351900000001@c.us');
    expect(ready).toHaveBeenCalledOnce();
  });

  it('allows tracked startup callbacks while content is closed and drains an in-flight ready pipeline', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const ready = vi.fn(async () => blocked);
    const ingress = new RuntimeIngressDrain(false);
    const handlers = ingress.wrap({ onReady: ready }, ['onReady']);

    const active = handlers.onReady?.('351900000001@c.us');
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    let drained = false;
    const drain = ingress.beginDrain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    await handlers.onReady?.('351900000002@c.us');
    expect(ready).toHaveBeenCalledOnce();

    release();
    await active;
    await drain;
    expect(drained).toBe(true);
  });

  it('fences new callbacks and waits for an in-flight callback before drain completes', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const ready = vi.fn(async () => blocked);
    const ingress = new RuntimeIngressDrain();
    const handlers = ingress.wrap({ onReady: ready });

    const active = handlers.onReady?.('351900000001@c.us');
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    let drained = false;
    const drain = ingress.beginDrain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    await handlers.onReady?.('351900000002@c.us');
    expect(ready).toHaveBeenCalledOnce();

    release();
    await active;
    await drain;
    expect(drained).toBe(true);
    expect(() => ingress.open()).toThrow('cannot be reopened');
  });
});

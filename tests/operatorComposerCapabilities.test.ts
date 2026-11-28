import { afterEach, expect, it, vi } from 'vitest';
import { loadComposerCapabilities } from '../src/platform/operatorConsole/client/src/pages/whatsapp/conversationCapabilities';

const ready = { canSend: true, refreshIntervalMs: 5000 };
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('recovers from the gateway restart using only the capability GET for the selected chat', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(new Response('', { status: 502 }))
    .mockResolvedValueOnce(Response.json(ready));
  vi.stubGlobal('fetch', fetcher);
  const loaded = vi.fn(), failed = vi.fn();
  loadComposerCapabilities('account', 'group@g.us', new AbortController().signal, loaded, failed);
  await vi.runAllTimersAsync();
  expect(failed).toHaveBeenCalledOnce();
  expect(loaded).toHaveBeenCalledWith(ready);
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetcher.mock.calls) {
    expect(url).toBe('/api/v1/whatsapp/capabilities?runtimeBindingId=account&chatId=group%40g.us');
    expect(init?.method ?? 'GET').toBe('GET');
  }
});

it('cancels pending retries when the operator leaves the chat', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => new Response('', { status: 503 }));
  vi.stubGlobal('fetch', fetcher);
  const controller = new AbortController(), loaded = vi.fn();
  loadComposerCapabilities('account', 'previous@g.us', controller.signal, loaded, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await vi.runAllTimersAsync();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(loaded).not.toHaveBeenCalled();
});

it('keeps a manual retry available after an error that should not be retried automatically', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn().mockResolvedValueOnce(new Response('', { status: 403 })).mockResolvedValueOnce(Response.json(ready));
  vi.stubGlobal('fetch', fetcher);
  const loaded = vi.fn();
  const retry = loadComposerCapabilities('account', 'manual@g.us', new AbortController().signal, loaded, vi.fn());
  await vi.runAllTimersAsync();
  expect(fetcher).toHaveBeenCalledOnce();
  retry();
  retry();
  await vi.runAllTimersAsync();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(loaded).toHaveBeenCalledWith(ready);
});

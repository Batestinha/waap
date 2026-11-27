import { afterEach, expect, it, vi } from 'vitest';
import { gatherViewerOffer } from '../src/platform/operatorConsole/client/src/pages/whatsappWeb/viewerIce';

const host = 'a=candidate:1 1 udp 1 192.0.2.1 5000 typ host\r\n';
const relay = 'a=candidate:2 1 udp 1 192.0.2.2 5001 typ relay\r\n';
const end = 'a=end-of-candidates\r\n';

function peer(sdp: string, iceGatheringState: RTCIceGatheringState = 'gathering') {
  return Object.assign(new EventTarget(), { localDescription: { sdp }, iceGatheringState }) as RTCPeerConnection;
}
afterEach(() => vi.useRealTimers());

it('sends a final candidate set when a TURN allocation precedes a stalled interface', async () => {
  vi.useFakeTimers();
  const result = gatherViewerOffer(peer(host + relay), new AbortController().signal, false);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await result).toBe(host + relay + end);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps a direct path after the final deadline and waits for relays first', async () => {
  vi.useFakeTimers();
  const resolved = vi.fn();
  const result = gatherViewerOffer(peer(host), new AbortController().signal, false).then(resolved);
  await vi.advanceTimersByTimeAsync(3000);
  expect(resolved).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(9000);
  await result;
  expect(resolved).toHaveBeenCalledWith(host + end);
});

it.each([[host, true], ['', false]] as const)('rejects a deadline without a usable candidate', async (sdp, relayOnly) => {
  vi.useFakeTimers();
  const rejection = expect(gatherViewerOffer(peer(sdp), new AbortController().signal, relayOnly)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(12000);
  await rejection;
});

it('returns completed SDP immediately and releases a pending offer on cancellation', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  expect(await gatherViewerOffer(peer(relay + end, 'complete'), controller.signal, true)).toBe(relay + end);
  const inFlight = gatherViewerOffer(peer(relay), controller.signal, true);
  controller.abort();
  await expect(inFlight).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { ARCHIVE_DELIVERY_FRAME_SCRIPT } from '../src/platform/chatArchive/chatArchiveDeliveryFrame';

describe('operator archive delivery frame', () => {
  it('updates the tick in place and ignores stale or unrelated messages', () => {
    const parent = { postMessage: vi.fn() };
    const setAttribute = vi.fn();
    const tick = { dataset: { archiveDelivery: 'msg', status: 'sent' }, setAttribute };
    const focus = { type: 'button' };
    const selection = { text: 'a selected message' };
    const document = { documentElement: { lang: 'en' }, querySelectorAll: () => [tick], activeElement: focus };
    let dispatch: (event: { source: object; data: object }) => void = () => undefined;
    const window = { parent, scrollY: 72, getSelection: () => selection,
      addEventListener: (_event: string, handler: typeof dispatch) => { dispatch = handler; } };
    runInNewContext(ARCHIVE_DELIVERY_FRAME_SCRIPT, { document, window });
    const envelope = { channel: 'wabp.archive-delivery', requestId: 5 };
    dispatch({ source: parent, data: { ...envelope, type: 'request' } });
    expect(parent.postMessage).toHaveBeenCalledWith({ ...envelope, type: 'messages', ids: ['msg'] }, '*');
    dispatch({ source: {}, data: { ...envelope, type: 'patch', delivery: { msg: 'read' } } });
    dispatch({ source: parent, data: { ...envelope, requestId: 4, type: 'patch', delivery: { msg: 'read' } } });
    expect(setAttribute).not.toHaveBeenCalled();
    dispatch({ source: parent, data: { ...envelope, type: 'patch', delivery: { msg: 'read' } } });
    expect(tick.dataset.status).toBe('read');
    expect(setAttribute).toHaveBeenCalledExactlyOnceWith('aria-label', 'Read');
    expect(document.activeElement).toBe(focus);
    expect(window.getSelection()).toBe(selection);
    expect(window.scrollY).toBe(72);
  });
});

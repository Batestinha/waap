import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { ARCHIVE_DELIVERY_FRAME_SCRIPT } from '../src/platform/chatArchive/chatArchiveDeliveryFrame';

describe('operator archive delivery frame', () => {
  it('reveals an unknown tick and advances it in place through sent, delivered and read', () => {
    const parent = { postMessage: vi.fn() };
    const setAttribute = vi.fn();
    const tick = { dataset: { archiveDelivery: 'msg', status: undefined as string | undefined }, hidden: true, setAttribute };
    const focus = { type: 'button' };
    const selection = { text: 'a selected message' };
    const document = { documentElement: { lang: 'en' }, querySelectorAll: (selector: string) => selector === '[data-archive-delivery]' ? [tick] : [], activeElement: focus };
    let dispatch: (event: { source: object; data: object }) => void = () => undefined;
    const window = { parent, scrollY: 72, getSelection: () => selection,
      addEventListener: (_event: string, handler: typeof dispatch) => { dispatch = handler; } };
    runInNewContext(ARCHIVE_DELIVERY_FRAME_SCRIPT, { document, window, setTimeout, clearTimeout });
    const envelope = { channel: 'wabp.archive-delivery', requestId: 5 };
    dispatch({ source: parent, data: { ...envelope, type: 'request' } });
    expect(parent.postMessage).toHaveBeenCalledWith({ ...envelope, type: 'messages', ids: ['msg'] }, '*');
    dispatch({ source: {}, data: { ...envelope, type: 'patch', delivery: { msg: 'read' } } });
    dispatch({ source: parent, data: { ...envelope, requestId: 4, type: 'patch', delivery: { msg: 'read' } } });
    expect(setAttribute).not.toHaveBeenCalled();
    dispatch({ source: parent, data: { ...envelope, type: 'patch', delivery: {} } });
    expect(tick).toMatchObject({ hidden: true, dataset: { status: undefined } });
    for (const [status, label] of [['sent', 'Sent'], ['delivered', 'Delivered'], ['read', 'Read']]) {
      dispatch({ source: parent, data: { ...envelope, type: 'patch', delivery: { msg: status } } });
      expect(tick).toMatchObject({ hidden: false, dataset: { status } });
      expect(setAttribute).toHaveBeenLastCalledWith('aria-label', label);
    }
    expect(document.activeElement).toBe(focus);
    expect(window.getSelection()).toBe(selection);
    expect(window.scrollY).toBe(72);
  });

  it('patches an incoming row from a state hint and hides its pin at expiry', () => {
    const parent = { postMessage: vi.fn() };
    const star = { hidden: true };
    const pin = { dataset: { archivePin: '' }, hidden: true };
    const option = { dataset: { archivePollOptionKey: 'key-1', archivePollSelected: 'false' } };
    const mark = { dataset: { archiveMarks: 'incoming' },
      querySelector: (selector: string) => selector === '[data-archive-pin]' ? pin : star,
      closest: () => ({ querySelectorAll: () => [option] }) };
    const document = { documentElement: { lang: 'en' },
      querySelectorAll: (selector: string) => selector === '[data-archive-marks]' ? [mark] : [] };
    let dispatch: (event: { source: object; data: object }) => void = () => undefined;
    const window = { parent, addEventListener: (_event: string, handler: typeof dispatch) => { dispatch = handler; } };
    vi.useFakeTimers();
    try {
      runInNewContext(ARCHIVE_DELIVERY_FRAME_SCRIPT, { document, window, setTimeout, clearTimeout, Date });
      const envelope = { channel: 'wabp.archive-delivery', requestId: 6 };
      dispatch({ source: parent, data: { ...envelope, type: 'request' } });
      expect(parent.postMessage).toHaveBeenCalledWith({ ...envelope, type: 'messages', ids: ['incoming'], includeMarks: true }, '*');
      dispatch({ source: parent, data: { ...envelope, type: 'patch', marks: {
        incoming: { starred: true, pinExpiresAt: new Date(Date.now() + 1000).toISOString() }
      }, pollSelections: { incoming: [{ id: 'key-1' }] } } });
      expect(option.dataset.archivePollSelected).toBe('true');
      expect(star.hidden).toBe(false);
      expect(pin.hidden).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(pin.hidden).toBe(true);
      dispatch({ source: parent, data: { ...envelope, type: 'patch', marks: { incoming: { starred: false, pinExpiresAt: null } },
        pollSelections: { incoming: [] } } });
      expect(star.hidden).toBe(true);
      expect(option.dataset.archivePollSelected).toBe('false');
    } finally { vi.useRealTimers(); }
  });

  it('updates and removes a mounted avatar in place after an authenticated frame patch', () => {
    const parent = { postMessage: vi.fn() };
    const tokens = new Set(['avatar', 'avatar-image', 'archive-avatar-old']);
    const avatar = {
      dataset: { archiveAvatarKey: 'person', archiveAvatarInitial: 'A' },
      classList: {
        [Symbol.iterator]: () => tokens.values(),
        remove: (name: string) => tokens.delete(name),
        toggle: (name: string, active: boolean) => active ? tokens.add(name) : tokens.delete(name)
      },
      textContent: '',
      closest: () => ({ dataset: { archiveMessageId: 'message' } }),
      append: vi.fn()
    };
    const document = { documentElement: { lang: 'en' }, querySelectorAll: (selector: string) => selector === '[data-archive-avatar-key]' ? [avatar] : [], createElement: () => ({}) };
    let dispatch: (event: { source: object; data: object }) => void = () => undefined;
    const window = { parent, addEventListener: (_event: string, handler: typeof dispatch) => { dispatch = handler; } };
    runInNewContext(ARCHIVE_DELIVERY_FRAME_SCRIPT, { document, window, setTimeout, clearTimeout });
    const envelope = { channel: 'wabp.archive-delivery', requestId: 7 };
    dispatch({ source: parent, data: { ...envelope, type: 'request-avatars' } });
    expect(parent.postMessage).toHaveBeenCalledWith({ ...envelope, type: 'avatar-messages', ids: ['message'] }, '*');
    dispatch({ source: parent, data: { ...envelope, type: 'patch-avatars', avatars: { person: 'data:image/svg+xml,<svg>' } } });
    expect(avatar.append).not.toHaveBeenCalled();
    dispatch({ source: parent, data: { ...envelope, type: 'patch-avatars', avatars: { person: 'data:image/png;base64,QQ==' } } });
    expect(avatar.append).toHaveBeenCalledWith(expect.objectContaining({ src: 'data:image/png;base64,QQ==' }));
    expect(tokens.has('archive-avatar-old')).toBe(false);
    dispatch({ source: parent, data: { ...envelope, type: 'patch-avatars', avatars: { person: null } } });
    expect(avatar.textContent).toBe('A');
    expect(tokens.has('avatar-fallback')).toBe(true);
  });
});

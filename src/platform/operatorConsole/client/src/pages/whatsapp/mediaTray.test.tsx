import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { openCamera, cameraError } from './ComposerCamera';
import { addTrayFiles, buildTrayPlan, canViewOnce, emptyCaption, prepareTrayItems, reorderTrayItems, sendTrayMessage } from './mediaTray';
import { preparePhoto, photoSize } from './photoFiles';
import { cropRectangle, rotateClockwise } from './photoGeometry';
import { prepareVoiceSend } from './voiceMessages';

vi.mock('../../api/client', async importOriginal => ({ ...await importOriginal<object>(), api: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const photo = new File(['pixels'], 'trail.jpg', { type: 'image/jpeg' });
const documentFile = new File(['route'], 'route.txt', { type: 'text/plain' });
const video = new File(['footage'], 'trail.mp4', { type: 'video/mp4' });
const caption = { text: 'Hi @123', mentionAll: true, tokens: [{ offset: 3, value: '123@lid', label: 'Rita' }] };

describe('media tray draft and delivery', () => {
  it.each(['document', 'voice'])('keeps the existing %s upload and request ID on a tracked queue failure', async kind => {
    const target = { runtimeBindingId: 'runtime', chatId: 'group@g.us' };
    const signal = new AbortController().signal;
    const queued = vi.fn();
    const tracked = { queued: vi.fn(), failed: vi.fn() };
    const track = vi.fn(() => tracked);
    const voice = prepareVoiceSend(target, {}, false, track);
    const audio = new Blob(['voice'], { type: 'audio/ogg' });
    const draft = addTrayFiles(undefined, [documentFile], caption, false)!;
    const [document] = buildTrayPlan(draft.items, {}, false, false);
    const send = () => kind === 'voice' ? voice(audio, signal, queued, false)
      : sendTrayMessage(target, document!, false, signal, queued, track);
    const request = vi.mocked(api);
    request.mockResolvedValueOnce({ id: 'existing-upload' }).mockRejectedValueOnce(new Error('Queue unavailable'))
      .mockResolvedValueOnce({ outboxId: 'outbox' });
    await expect(send()).rejects.toThrow('Queue unavailable');
    expect(tracked.failed).toHaveBeenCalledOnce();
    expect(queued).not.toHaveBeenCalled();
    await send();
    expect(request.mock.calls.map(([path]) => path.split('?')[0])).toEqual([
      '/api/v1/whatsapp/attachments', '/api/v1/whatsapp/messages', '/api/v1/whatsapp/messages'
    ]);
    expect(request.mock.calls[2]?.[1]?.bodyJson).toEqual(request.mock.calls[1]?.[1]?.bodyJson);
    expect(queued).toHaveBeenCalledOnce();
  });

  it('moves the full draft into the first caption, caps selections, and preserves reorder identity', () => {
    const draft = addTrayFiles(undefined, [photo, documentFile, ...Array<File>(10).fill(video)], caption, false)!;
    expect(draft.items).toHaveLength(10);
    expect(draft.error).toMatch(/up to 10/);
    expect(draft.items[0]?.caption).toEqual(caption);
    expect(draft.items[1]?.caption).toEqual(emptyCaption);
    expect(draft.original?.caption).toEqual(caption);
    expect(reorderTrayItems(draft.items, 0, 2).slice(0, 3).map(item => item.file)).toEqual([documentFile, video, photo]);
    expect(reorderTrayItems(draft.items, 0, -1)).toBe(draft.items);
    expect(canViewOnce(draft.items)).toBe(false);
    expect(canViewOnce(draft.items.slice(0, 1))).toBe(true);
    expect(addTrayFiles(undefined, [photo], caption, false, { document: true })?.items[0]?.kind).toBe('document');
  });

  it('groups album media and preserves document order, with oversize video and GIF sent separately', () => {
    const longVideo = new File([new Uint8Array(8 * 1024 * 1024 + 1)], 'long.mp4', { type: 'video/mp4' });
    const gif = new File(['animated'], 'trail.gif', { type: 'image/gif' });
    const otherDocument = new File(['details'], 'details.txt', { type: 'text/plain' });
    const draft = addTrayFiles(undefined, [photo, documentFile, video, otherDocument, longVideo, gif], caption, false)!;
    const quote = { quotedMessageId: 'original', quotedChatId: 'source@g.us' };
    const plan = buildTrayPlan(draft.items, quote, false, true);
    expect(plan.map(message => message.items.map(item => item.file))).toEqual([[photo, video], [documentFile], [otherDocument], [longVideo], [gif]]);
    expect(plan.map(message => message.album)).toEqual([true, false, false, false, false]);
    expect(plan.map(message => message.quote)).toEqual([quote, {}, {}, {}, {}]);
    expect(buildTrayPlan(draft.items, quote, false, false)).toHaveLength(6);
    expect(canViewOnce(draft.items.slice(-1))).toBe(false);
  });

  it('reuses the failed message request and upload and continues in order', async () => {
    const target = { runtimeBindingId: 'runtime', chatId: 'group@g.us' };
    const draft = addTrayFiles(undefined, [photo, video, documentFile, documentFile], caption, false)!;
    const [album, failed, later] = buildTrayPlan(draft.items, { quotedMessageId: 'original' }, false, true);
    const signal = new AbortController().signal;
    const queued = vi.fn();
    const deliveries = new Map<string, { id: string; status: string; lastError: string | null }>();
    let uploads = 0;
    vi.mocked(api).mockImplementation(async (path, options) => {
      if (path.startsWith('/api/v1/whatsapp/attachments')) return { id: `file-${++uploads}` } as never;
      if (path === '/api/v1/whatsapp/messages') {
        const { requestId: id, retryFailedMedia } = options?.bodyJson as { requestId: string; retryFailedMedia?: boolean };
        const shouldFail = id === failed!.requestId && !retryFailedMedia;
        deliveries.set(id, { id, status: shouldFail ? 'FAILED' : 'SENT', lastError: shouldFail ? 'Document failed' : null });
        return { outboxId: id } as never;
      }
      return [deliveries.get(new URL(path, 'https://fixture.test').searchParams.get('outboxId')!)] as never;
    });
    await sendTrayMessage(target, album!, false, signal, queued);
    await expect(sendTrayMessage(target, failed!, false, signal, queued)).rejects.toThrow('Document failed');
    await sendTrayMessage(target, failed!, false, signal, queued);
    await sendTrayMessage(target, later!, false, signal, queued);

    const messages = vi.mocked(api).mock.calls.filter(([path]) => path === '/api/v1/whatsapp/messages').map(([, options]) => options?.bodyJson);
    expect(messages).toEqual([
      { ...target, requestId: album!.requestId, content: { kind: 'album', attachmentIds: ['file-1', 'file-2'],
        itemCaptions: [{ caption: caption.text, mentionedWids: ['123@lid'], mentionAll: true }, {}], quotedMessageId: 'original' } },
      { ...target, requestId: failed!.requestId, content: { kind: 'document', attachmentId: 'file-3' } },
      { ...target, requestId: failed!.requestId, content: { kind: 'document', attachmentId: 'file-3' }, retryFailedMedia: true },
      { ...target, requestId: later!.requestId, content: { kind: 'document', attachmentId: 'file-4' } }
    ]);
    expect(uploads).toBe(4);
  });
});

describe('photo editing and preparation', () => {
  it('fits landscape and portrait photos without stretching or upscaling', () => {
    expect(photoSize(8000, 4000, 1600)).toEqual({ width: 1600, height: 800 });
    expect(photoSize(4000, 8000, 4096)).toEqual({ width: 2048, height: 4096 });
    expect(photoSize(100, 50, 1600)).toEqual({ width: 100, height: 50 });
  });

  it('clamps a crop drawn in either direction and rotates exactly 90 degrees', () => {
    expect(cropRectangle({ x: 80, y: 120 }, { x: -5, y: 10 }, 90, 100)).toEqual({ x: 0, y: 10, width: 80, height: 90 });
    expect(cropRectangle({ x: 90, y: 100 }, { x: 90, y: 100 }, 90, 100)).toEqual({ x: 89, y: 99, width: 1, height: 1 });
    expect(rotateClockwise(200, 300)).toEqual({ width: 300, height: 200, transform: [0, 1, -1, 0, 300, 0] });
  });

  it('decodes with orientation, retains small transparent PNG, and releases graphics resources', async () => {
    const close = vi.fn();
    const bitmap = vi.fn(async () => ({ width: 1600, height: 1100, close }));
    vi.stubGlobal('createImageBitmap', bitmap);
    const context = { drawImage: vi.fn(), fillRect: vi.fn(), getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([80, 80, 80, 0]) })) };
    const canvas = { width: 0, height: 0, getContext: vi.fn(() => context),
      toBlob: (callback: BlobCallback, type: string) => callback(new Blob(['encoded'], { type })) };
    vi.stubGlobal('document', { createElement: () => canvas });

    const input = new File(['rgba'], 'landscape.png', { type: 'image/png' });
    await expect(preparePhoto(input, false)).resolves.toMatchObject({ type: 'image/png', name: 'landscape.png' });
    expect(canvas.getContext).toHaveBeenNthCalledWith(1, '2d', { willReadFrequently: true });
    await expect(preparePhoto(new File(['webp'], 'trail.webp', { type: 'image/webp' }), true))
      .resolves.toMatchObject({ type: 'image/jpeg', name: 'trail.jpg' });
    expect(bitmap).toHaveBeenCalledWith(input, { imageOrientation: 'from-image' });
    expect(close).toHaveBeenCalledTimes(2);
    expect(canvas).toMatchObject({ width: 0, height: 0 });
    bitmap.mockRejectedValueOnce(new Error('Invalid image'));
    const draft = addTrayFiles(undefined, [photo], emptyCaption, false)!;
    await expect(prepareTrayItems(draft.items, new AbortController().signal)).rejects.toMatchObject({ id: draft.selected });
  });
});

describe('webcam acquisition', () => {
  it('asks only for video, uses the selected device, and stops a late stream after dismissal', async () => {
    const stop = vi.fn();
    const media = { getTracks: () => [{ stop }] } as unknown as MediaStream;
    let grant!: (stream: MediaStream) => void;
    const getUserMedia = vi.fn(() => new Promise<MediaStream>(resolve => { grant = resolve; }));
    const controller = new AbortController();
    const stream = openCamera({ getUserMedia } as unknown as MediaDevices, 'second', controller.signal);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: false, video: { deviceId: { exact: 'second' } } });
    controller.abort();
    grant(media);
    await expect(stream).rejects.toMatchObject({ name: 'AbortError' });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('stops active video on abort and shows different guidance for denied and missing cameras', async () => {
    const stop = vi.fn();
    const media = { getTracks: () => [{ stop }] } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => media);
    const controller = new AbortController();
    await expect(openCamera({ getUserMedia } as unknown as MediaDevices, undefined, controller.signal)).resolves.toBe(media);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: false, video: true });
    controller.abort();
    expect(stop).toHaveBeenCalledOnce();
    expect(cameraError(new DOMException('', 'NotAllowedError'), false)).toMatch(/Allow camera access/);
    expect(cameraError(new DOMException('', 'NotFoundError'), false)).toMatch(/Connect a camera/);
    await expect(openCamera(undefined, undefined, new AbortController().signal)).rejects.toMatchObject({ name: 'NotSupportedError' });
  });
});

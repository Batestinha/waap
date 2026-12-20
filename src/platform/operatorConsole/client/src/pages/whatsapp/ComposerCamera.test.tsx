import * as React from 'react';
import type { EffectCallback, ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ComposerCamera } from './ComposerCamera';

const hooks = vi.hoisted(() => ({ effect: vi.fn(), stateChanged: vi.fn() }));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useCallback: (callback: unknown) => callback,
  useEffect: hooks.effect,
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, hooks.stateChanged],
}));

beforeEach(() => { vi.stubGlobal('React', React); });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function openPreview(enumerateDevices?: () => Promise<MediaDeviceInfo[]>) {
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }], getVideoTracks: () => [] };
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices } });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const dialog = ComposerCamera({ pt: false, onDismiss: vi.fn(), onCapture: vi.fn() }) as ReactElement<{ children: ReactElement[] }>;
  const video = dialog.props.children.find(child => child?.type === 'video') as
    ReactElement<{ ref: (element: { srcObject: typeof stream | null } | null) => void }>;
  const mountVideo = video.props.ref;
  const effect = hooks.effect.mock.calls[0]?.[0] as EffectCallback;
  const cleanup = effect();
  if (!cleanup) throw new Error('Camera effect did not register cleanup');
  return { stream, stop, mountVideo, cleanup };
}

it('attaches a granted stream when the dialog mounts the video later', async () => {
  const listDevices = vi.fn().mockResolvedValue([]);
  const { stream, stop, mountVideo, cleanup } = openPreview(listDevices);
  try {
    await vi.waitFor(() => expect(listDevices).toHaveBeenCalledOnce());
    const element = { srcObject: null };
    mountVideo(element);
    expect(element.srcObject).toBe(stream);
    mountVideo(null);
    expect(element.srcObject).toBeNull();
  } finally {
    cleanup();
  }
  expect(stop).toHaveBeenCalledOnce();
});

it('stops the stream when the video never mounts', async () => {
  const listDevices = vi.fn().mockResolvedValue([]);
  const { stop, cleanup } = openPreview(listDevices);
  try {
    await vi.waitFor(() => expect(listDevices).toHaveBeenCalledOnce());
  } finally {
    cleanup();
  }
  expect(stop).toHaveBeenCalledOnce();
});

it.each([
  ['rejects', () => Promise.reject(new Error('Cannot list devices'))],
  ['throws', () => { throw new Error('Cannot list devices'); }],
  ['is missing', undefined],
] as const)('keeps the preview when enumerateDevices %s', async (_label, enumerate) => {
  const { stream, stop, mountVideo, cleanup } = openPreview(enumerate);
  const element = { srcObject: null };
  try {
    mountVideo(element);
    await vi.waitFor(() => expect(hooks.stateChanged).toHaveBeenCalledWith([]));
    expect(element.srcObject).toBe(stream);
    expect(stop).not.toHaveBeenCalled();
    const messages = hooks.stateChanged.mock.calls.filter(([value]) => typeof value === 'string' && value);
    expect(messages).toEqual([]);
  } finally {
    cleanup();
  }
  expect(element.srcObject).toBeNull();
  expect(stop).toHaveBeenCalledOnce();
});

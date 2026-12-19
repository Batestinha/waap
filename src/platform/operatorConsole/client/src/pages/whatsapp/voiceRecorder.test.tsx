import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVoiceRecorder, type SendVoice } from './voiceRecorder';

class FakeMediaRecorder {
  static latest: FakeMediaRecorder;
  static isTypeSupported = () => true;
  readonly mimeType = 'audio/ogg';
  state: RecordingState = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onpause: (() => void) | null = null;
  onresume: (() => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeMediaRecorder.latest = this; }
  start() { this.state = 'recording'; }
  requestData() { this.emit(new Blob(['audio'], { type: this.mimeType })); }
  emit(data: Blob) { this.ondataavailable?.({ data }); }
  pause() { this.state = 'paused'; this.onpause?.(); }
  resume() { this.state = 'recording'; this.onresume?.(); }
  stop() { this.state = 'inactive'; this.requestData(); this.onstop?.(); }
}

function setup() {
  let ms = 0;
  const track = { stop: vi.fn(), enabled: true };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn(async () => stream);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.useFakeTimers();
  const activity = vi.fn();
  const sent = vi.fn();
  const update = vi.fn();
  const recorder = createVoiceRecorder({ activity, sent, update, errorMessage: String, now: () => ms });
  const tick = (elapsed: number) => { ms += elapsed; vi.advanceTimersByTime(elapsed); };
  return { recorder, activity, sent, track, tick, stream, getUserMedia };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('voice recording', () => {
  it('records, pauses for playback, resumes, and sends once with paused time excluded', async () => {
    const { recorder, activity, sent, track, tick, stream } = setup();
    const send = vi.fn<SendVoice>(async (_audio, _signal, queued) => { queued(); });
    await recorder.start(send);
    expect(recorder.getState().phase).toBe('recording');
    expect(activity).toHaveBeenLastCalledWith(true, stream);
    tick(2000);
    recorder.pause();
    const paused = recorder.getState();
    expect(paused).toMatchObject({ phase: 'paused', elapsed: 2000, audio: { type: 'audio/ogg', size: 5 } });
    expect(track.enabled).toBe(false);
    expect(activity).toHaveBeenLastCalledWith(false);
    tick(8000);
    recorder.resume();
    expect(track.enabled).toBe(true);
    expect(activity).toHaveBeenLastCalledWith(true, stream);
    tick(1500);
    recorder.send();
    recorder.send();
    expect(recorder.getState()).toMatchObject({ phase: 'queued', elapsed: 3500 });
    expect(activity).toHaveBeenLastCalledWith(false);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(await send.mock.calls[0]?.[0].text()).toBe('audioaudio');
    await Promise.resolve();
    expect(recorder.getState().phase).toBe('idle');
    expect(sent).toHaveBeenCalledOnce();
  });

  it('keeps the same audio after a failed send until retry succeeds', async () => {
    const { recorder, sent } = setup();
    const send = vi.fn<SendVoice>().mockRejectedValueOnce(new Error('Upload failed')).mockResolvedValueOnce(undefined);
    await recorder.start(send);
    recorder.send();
    await Promise.resolve();
    expect(recorder.getState()).toMatchObject({ phase: 'ready', failure: 'Error: Upload failed' });
    expect(sent).not.toHaveBeenCalled();
    const audio = recorder.getState().audio;
    recorder.send();
    expect(send.mock.calls[1]?.[0]).toBe(audio);
    await Promise.resolve();
    expect(recorder.getState().phase).toBe('idle');
  });

  it.each(['recording', 'paused'])('discards a %s voice note without sending it', async phase => {
    const { recorder, track, activity } = setup();
    const send = vi.fn();
    await recorder.start(send);
    if (phase === 'paused') recorder.pause();
    recorder.discard();
    expect(recorder.getState().phase).toBe('idle');
    expect(FakeMediaRecorder.latest.state).toBe('inactive');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(activity).toHaveBeenLastCalledWith(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('restores a failed recording after a chat switch with the same send attempt', async () => {
    const { recorder, sent } = setup();
    const send = vi.fn<SendVoice>().mockRejectedValueOnce(new Error('Send failed')).mockResolvedValueOnce(undefined);
    await recorder.start(send, 'quote');
    recorder.toggleViewOnce();
    recorder.pause();
    expect(recorder.getState()).toMatchObject({ phase: 'paused', viewOnce: true });
    recorder.send();
    await Promise.resolve();
    const audio = recorder.getState().audio;
    const draft = recorder.takeDraft();
    expect(recorder.getState().phase).toBe('idle');
    recorder.restore(draft!);
    expect(recorder.getState()).toMatchObject({ phase: 'ready', failure: 'Error: Send failed', viewOnce: true });
    recorder.toggleViewOnce();
    recorder.send();
    expect(send.mock.calls[1]?.[0]).toBe(audio);
    expect(send.mock.calls.map(call => call[3])).toEqual([true, true]);
    await Promise.resolve();
    expect(sent).toHaveBeenCalledWith('quote');
  });

  it('cleans up microphone access that resolves after switching chats', async () => {
    const { recorder, getUserMedia, stream, track, activity } = setup();
    let grant!: (value: typeof stream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
    const opening = recorder.start(vi.fn());
    recorder.discard();
    grant(stream);
    await opening;
    expect(track.stop).toHaveBeenCalledOnce();
    expect(activity).not.toHaveBeenCalled();
    expect(recorder.getState().phase).toBe('idle');
  });

  it('reports a denied microphone without entering recording', async () => {
    const { recorder, getUserMedia, activity } = setup();
    getUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    await recorder.start(vi.fn());
    expect(recorder.getState()).toMatchObject({ phase: 'idle', notice: 'microphone-denied' });
    expect(activity).not.toHaveBeenCalled();
  });

  it('warns and stops at the duration limit, keeping the audio ready', async () => {
    const { recorder, tick, track } = setup();
    await recorder.start(vi.fn());
    tick(59 * 60_000);
    expect(recorder.getState()).toMatchObject({ phase: 'recording', notice: 'near-limit' });
    tick(60_000);
    expect(recorder.getState()).toMatchObject({ phase: 'ready', notice: 'limit', elapsed: 3_600_000 });
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('stops near the upload limit and preserves the in-limit recording', async () => {
    const { recorder, track } = setup();
    await recorder.start(vi.fn());
    const limit = 100 * 1024 * 1024;
    FakeMediaRecorder.latest.emit({ size: limit - 1024 } as Blob);
    expect(recorder.getState()).toMatchObject({ phase: 'ready', notice: 'limit' });
    expect(track.stop).toHaveBeenCalledOnce();
  });
});

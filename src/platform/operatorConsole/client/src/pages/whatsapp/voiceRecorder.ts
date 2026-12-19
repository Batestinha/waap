const MAX_DURATION = 60 * 60 * 1000;
// Keep in step with OPERATOR_UPLOAD_LIMIT in operatorAttachmentStore.ts.
const MAX_BYTES = 100 * 1024 * 1024;
const CHUNK_MS = 500;
const AUDIO_BITRATE = 32_000;
const LIMIT_HEADROOM = 64 * 1024;

type Phase = 'idle' | 'opening' | 'recording' | 'pausing' | 'paused' | 'finishing' | 'ready' | 'sending' | 'queued';
type Notice = 'near-limit' | 'limit' | 'microphone-denied' | 'microphone-error' | 'recording-error' | 'empty-recording';
export interface VoiceRecorderState {
  phase: Phase;
  elapsed: number;
  audio?: Blob;
  notice?: Notice;
  failure?: string;
  viewOnce?: boolean;
  sendAttempted?: boolean;
}

export type SendVoice = (audio: Blob, signal: AbortSignal, queued: () => void, viewOnce: boolean) => Promise<void>;
export interface VoiceDraft {
  state: VoiceRecorderState & { audio: Blob };
  send: SendVoice;
  replyTo?: string | undefined;
}
type Capture = {
  controller: AbortController;
  recorder?: MediaRecorder;
  stream?: MediaStream;
  parts: Blob[];
  size: number;
  elapsed: number;
  started?: number;
  timer?: ReturnType<typeof setInterval>;
  notice?: Notice;
  send: SendVoice;
  replyTo?: string | undefined;
  submit: boolean;
  viewOnce: boolean;
  sendAttempted: boolean;
};

const idle: VoiceRecorderState = { phase: 'idle', elapsed: 0 };

export function createVoiceRecorder(options: {
  update(state: VoiceRecorderState): void;
  activity(recording: boolean, stream?: MediaStream): void;
  sent(replyTo: string | undefined): void;
  errorMessage(error: unknown): string;
  now?: () => number;
}) {
  const now = options.now ?? (() => performance.now());
  let capture: Capture | undefined;
  let state = idle;
  function show(next: VoiceRecorderState) {
    state = capture ? { ...next, viewOnce: capture.viewOnce, sendAttempted: capture.sendAttempted } : next;
    options.update(state);
  }
  function time(current: Capture) {
    return Math.min(MAX_DURATION, current.elapsed + (current.started === undefined ? 0 : now() - current.started));
  }
  function endActivity(current: Capture) {
    if (current.started !== undefined) {
      current.elapsed = time(current);
      delete current.started;
      options.activity(false);
    }
    clearInterval(current.timer);
  }
  function stopTracks(current: Capture) {
    current.stream?.getTracks().forEach(track => track.stop());
    delete current.stream;
  }
  function reset() {
    const current = capture;
    capture = undefined;
    if (current) {
      current.controller.abort();
      endActivity(current);
      const recorder = current.recorder;
      if (recorder) {
        recorder.ondataavailable = recorder.onpause = recorder.onresume = recorder.onstop = recorder.onerror = null;
        if (recorder.state !== 'inactive') recorder.stop();
      }
      stopTracks(current);
    }
    show(idle);
  }
  function finish(current: Capture, submit: boolean) {
    if (!current.recorder || current.recorder.state === 'inactive') return;
    current.submit = submit;
    endActivity(current);
    show({ ...state, elapsed: current.elapsed, phase: 'finishing' });
    current.recorder.stop();
    stopTracks(current);
  }
  async function submit(current: Capture, audio: Blob) {
    current.sendAttempted = true;
    show({ phase: 'sending', elapsed: current.elapsed, audio, ...(current.notice ? { notice: current.notice } : {}) });
    try {
      await current.send(audio, current.controller.signal, () => {
        if (capture === current) show({ ...state, phase: 'queued' });
      }, current.viewOnce);
      if (capture !== current) return;
      reset();
      options.sent(current.replyTo);
    } catch (error) {
      if (capture === current) show({ ...state, phase: 'ready', failure: options.errorMessage(error) });
    }
  }
  function beginActivity(current: Capture) {
    current.started = now();
    options.activity(true, current.stream);
    show({ phase: 'recording', elapsed: current.elapsed, ...(current.notice ? { notice: current.notice } : {}) });
    current.timer = setInterval(() => {
      const elapsed = time(current);
      if (elapsed < MAX_DURATION && MAX_DURATION - elapsed <= 60_000) current.notice = 'near-limit';
      if (elapsed >= MAX_DURATION) {
        current.notice = 'limit';
        finish(current, false);
      } else {
        show({ phase: 'recording', elapsed, ...(current.notice ? { notice: current.notice } : {}) });
      }
    }, 250);
  }
  function audioSoFar(current: Capture, mimeType: string) {
    return new Blob(current.parts, { type: mimeType || current.parts[0]?.type || 'audio/webm' });
  }

  return {
    async start(send: SendVoice, replyTo?: string) {
      if (state.phase !== 'idle') return;
      const current: Capture = { controller: new AbortController(), parts: [], size: 0, elapsed: 0,
        submit: false, viewOnce: false, sendAttempted: false, send, replyTo };
      capture = current;
      show({ phase: 'opening', elapsed: 0 });
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
        current.stream = stream;
        if (capture !== current) {
          stopTracks(current);
          return;
        }
        const mimeType = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/mp4']
          .find(type => MediaRecorder.isTypeSupported(type));
        const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: AUDIO_BITRATE });
        current.recorder = recorder;
        recorder.ondataavailable = event => {
          if (capture !== current || !event.data.size) return;
          const size = current.size + event.data.size;
          if (size <= MAX_BYTES) {
            current.parts.push(event.data);
            current.size = size;
            if (state.phase === 'paused') show({ ...state, audio: audioSoFar(current, recorder.mimeType) });
          }
          if (size >= MAX_BYTES - 1024 * 1024 && !current.notice) current.notice = 'near-limit';
          if (size >= MAX_BYTES - LIMIT_HEADROOM) {
            current.notice = 'limit';
            finish(current, false);
          }
        };
        recorder.onpause = () => {
          if (capture !== current || state.phase !== 'pausing') return;
          current.stream?.getAudioTracks().forEach(track => { track.enabled = false; });
          const audio = audioSoFar(current, recorder.mimeType);
          show({ ...state, phase: 'paused', ...(audio.size ? { audio } : {}) });
        };
        recorder.onresume = () => {
          if (capture === current && state.phase === 'paused') beginActivity(current);
        };
        recorder.onerror = () => {
          if (capture !== current) return;
          current.notice = 'recording-error';
          current.submit = false;
          endActivity(current);
        };
        recorder.onstop = () => {
          if (capture !== current) return;
          endActivity(current);
          stopTracks(current);
          const audio = audioSoFar(current, recorder.mimeType);
          if (!audio.size) {
            const notice = current.notice ?? 'empty-recording';
            reset();
            show({ ...idle, notice });
          } else if (current.submit) {
            void submit(current, audio);
          } else {
            show({ phase: 'ready', elapsed: current.elapsed, audio, ...(current.notice ? { notice: current.notice } : {}) });
          }
        };
        recorder.start(CHUNK_MS);
        beginActivity(current);
      } catch (error) {
        if (capture !== current) return;
        reset();
        const name = error instanceof Error ? error.name : '';
        show({ ...idle, notice: name === 'NotAllowedError' || name === 'SecurityError' ? 'microphone-denied' : 'microphone-error' });
      }
    },
    pause() {
      const current = capture;
      if (!current?.recorder || state.phase !== 'recording') return;
      endActivity(current);
      show({ phase: 'pausing', elapsed: current.elapsed, ...(current.notice ? { notice: current.notice } : {}) });
      current.recorder.requestData();
      current.recorder.pause();
    },
    resume() {
      const current = capture;
      if (!current?.recorder || state.phase !== 'paused' || current.recorder.state !== 'paused') return;
      current.stream?.getAudioTracks().forEach(track => { track.enabled = true; });
      current.recorder.resume();
    },
    send() {
      const current = capture;
      if (!current) return;
      if (state.phase === 'recording' || state.phase === 'paused') finish(current, true);
      else if (state.phase === 'ready' && state.audio) void submit(current, state.audio);
    },
    toggleViewOnce() {
      if (!capture || capture.sendAttempted || !['recording', 'paused', 'ready'].includes(state.phase)) return;
      capture.viewOnce = !capture.viewOnce;
      show(state);
    },
    discard: reset,
    stopCapture() {
      if (capture) finish(capture, false);
    },
    takeDraft(): VoiceDraft | undefined {
      const draft = capture && state.audio ? {
        state: { ...state, audio: state.audio }, send: capture.send, replyTo: capture.replyTo,
      } : undefined;
      reset();
      return draft;
    },
    restore(draft: VoiceDraft) {
      capture = {
        controller: new AbortController(), parts: [], size: draft.state.audio.size,
        elapsed: draft.state.elapsed, submit: false, send: draft.send, replyTo: draft.replyTo,
        viewOnce: draft.state.viewOnce === true, sendAttempted: draft.state.sendAttempted === true,
        ...(draft.state.notice ? { notice: draft.state.notice } : {}),
      };
      show({ ...draft.state, phase: 'ready' });
    },
    elapsed: () => capture ? time(capture) : 0,
    getState: () => state,
  };
}

export type VoiceRecorder = ReturnType<typeof createVoiceRecorder>;

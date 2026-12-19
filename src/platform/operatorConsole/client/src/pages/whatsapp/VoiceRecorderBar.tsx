import { useEffect, useRef, useState } from 'react';
import { Alert, Button, useFeedback } from '#ui';
import { CircleDashed, Pause } from 'lucide-react';
import { Mic, Play, RotateCw, Send, Trash2 } from '../../components/ActionSymbols';
import type { VoiceRecorder, VoiceRecorderState } from './voiceRecorder';

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function voiceRecorderNotice(notice: VoiceRecorderState['notice'], pt: boolean) {
  switch (notice) {
    case 'microphone-denied':
      return pt ? 'Acesso ao microfone recusado. Permite o acesso nas permissões do site no navegador e tenta novamente.'
        : 'Microphone access was denied. Allow the microphone in your browser’s site permissions and try again.';
    case 'microphone-error':
      return pt ? 'Não foi possível ligar o microfone. Verifica se está disponível e tenta novamente.'
        : 'Could not start the microphone. Check that it is available and try again.';
    case 'near-limit':
      return pt ? 'A gravação está a chegar ao limite.' : 'The recording is nearing its limit.';
    case 'limit':
      return pt ? 'A gravação atingiu o limite. Podes ouvi-la ou enviá-la.' : 'The recording reached its limit. You can play it or send it.';
    case 'recording-error':
      return pt ? 'O microfone deixou de gravar.' : 'The microphone stopped recording.';
    case 'empty-recording':
      return pt ? 'Não foi gravado áudio. Tenta novamente.' : 'No audio was recorded. Try again.';
    default: return '';
  }
}

function VoicePlayback({ blob, elapsed, pt }: { blob: Blob; elapsed: number; pt: boolean }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const node = audio.current;
    if (!node) return;
    const url = URL.createObjectURL(blob);
    node.src = url;
    return () => {
      node.pause();
      node.removeAttribute('src');
      URL.revokeObjectURL(url);
    };
  }, [blob]);
  const label = playing ? (pt ? 'Pausar reprodução' : 'Pause playback') : (pt ? 'Ouvir gravação' : 'Play recording');
  // An unfinished MediaRecorder blob may report an infinite duration.
  const total = Math.max(0.1, mediaDuration || elapsed / 1000);
  const position = Math.min(currentTime, total);
  const played = duration(position * 1000);
  const full = duration(total * 1000);
  return <div className="voice-playback">
    <audio ref={audio} preload="metadata"
      onLoadStart={() => { setCurrentTime(0); setMediaDuration(0); setFailed(false); }}
      onDurationChange={event => {
        const value = event.currentTarget.duration;
        setMediaDuration(Number.isFinite(value) ? value : 0);
      }}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
      onEnded={() => setPlaying(false)} onError={() => setFailed(true)}
      onTimeUpdate={event => setCurrentTime(event.currentTarget.currentTime)}/>
    <Button variant="text" aria-label={label} title={label} icon={playing ? <Pause size={18}/> : <Play size={18}/>}
      disabled={failed} onClick={() => {
        const node = audio.current;
        if (!node) return;
        if (node.paused) void node.play().catch(() => setFailed(true));
        else node.pause();
      }}/>
    <input type="range" className="voice-playback-position" aria-label={pt ? 'Posição da reprodução' : 'Playback position'}
      aria-valuetext={pt ? `${played} de ${full}` : `${played} of ${full}`}
      min={0} max={total} step={0.1} value={position} disabled={failed}
      style={{ backgroundSize: `${position / total * 100}% 100%, 100% 100%` }}
      onChange={event => {
        const node = audio.current;
        if (!node) return;
        node.currentTime = event.currentTarget.valueAsNumber;
        setCurrentTime(node.currentTime);
      }}/>
    <time className="voice-recorder-time" aria-hidden="true">{played}</time>
    {failed && <span role="status">{pt ? 'A pré-visualização do áudio não está disponível.' : 'Audio preview is unavailable.'}</span>}
  </div>;
}

const LEVEL_BARS = 24;

function VoiceLevel({ stream }: { stream: MediaStream | undefined }) {
  const waveform = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!stream || !window.AudioContext || !waveform.current) return;
    const bars = waveform.current.querySelectorAll('span');
    let context: AudioContext | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      void context.resume().catch(() => undefined);
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
      const levels = new Float32Array(bars.length).fill(0.12);
      timer = setInterval(() => {
        if (reduced.matches) return;
        analyser.getFloatTimeDomainData(samples);
        const rms = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
        levels.copyWithin(0, 1);
        levels[levels.length - 1] = Math.min(1, 0.12 + rms * 4);
        bars.forEach((bar, index) => { bar.style.setProperty('--voice-level', String(levels[index])); });
      }, 100);
    } catch { /* The microphone remains usable if Web Audio is unavailable. */ }
    return () => {
      clearInterval(timer);
      void context?.close().catch(() => undefined);
    };
  }, [stream]);
  return <div ref={waveform} className="voice-level" aria-hidden="true">
    {Array.from({ length: LEVEL_BARS }, (_, index) => <span key={index}/>)}
  </div>;
}

export function VoiceRecorderBar({ recorder, state, stream, canSend, onDismiss }: {
  recorder: VoiceRecorder; state: VoiceRecorderState; stream: MediaStream | undefined; canSend: boolean; onDismiss(): void;
}) {
  const pt = navigator.language.startsWith('pt');
  const { dialogs } = useFeedback();
  const discardButton = useRef<HTMLButtonElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<ReturnType<typeof dialogs.confirm> | null>(null);
  useEffect(() => {
    discardButton.current?.focus();
    return () => confirmation.current?.destroy();
  }, []);
  useEffect(() => {
    if (state.failure) sendButton.current?.focus();
  }, [state.failure]);
  const locked = state.phase === 'sending' || state.phase === 'queued' || state.phase === 'finishing';
  const notice = voiceRecorderNotice(state.notice, pt);
  const discard = () => {
    recorder.discard();
    onDismiss();
  };
  const discardLabel = pt ? 'Apagar gravação' : 'Discard recording';
  const pauseLabel = pt ? 'Pausar gravação' : 'Pause recording';
  const resumeLabel = pt ? 'Continuar a gravar' : 'Resume recording';
  const sendLabel = pt ? 'Enviar mensagem de voz' : 'Send voice message';
  const retryLabel = pt ? 'Tentar novamente' : 'Retry';
  const viewOnceLabel = pt ? 'Ver uma vez' : 'View once';
  const opening = state.phase === 'opening';
  const recording = state.phase === 'recording';
  const paused = state.phase === 'paused';
  const playable = (paused || state.phase === 'ready') && state.audio;
  return <div className="voice-recorder" role="group" aria-label={pt ? 'Gravador de voz' : 'Voice recorder'}>
    {notice && <span className="voice-recorder-notice" role="status">{notice}</span>}
    {state.failure && <Alert tone="error" title={state.failure}/>}
    <div className="voice-recorder-controls">
      <Button ref={discardButton} variant="text" destructive icon={<Trash2 size={18}/>}
        aria-label={discardLabel} title={discardLabel} disabled={locked} onClick={() => {
          if (recorder.elapsed() < 10_000) {
            discard();
            return;
          }
          if (confirmation.current) return;
          confirmation.current = dialogs.confirm({
            title: pt ? 'Apagar a gravação?' : 'Discard this recording?',
            className: 'voice-discard-dialog',
            cancelLabel: pt ? 'Cancelar' : 'Cancel',
            confirm: { label: discardLabel, destructive: true, onPress: discard },
          });
          void confirmation.current.then(() => { confirmation.current = null; });
        }}/>
      {opening ? <span role="status">{pt ? 'A ligar o microfone…' : 'Starting microphone…'}</span>
        : <time className="voice-recorder-time" aria-label={pt ? 'Duração da gravação' : 'Recording duration'}>{duration(state.elapsed)}</time>}
      {recording && <VoiceLevel stream={stream}/>}
      {playable && <VoicePlayback blob={playable} elapsed={state.elapsed} pt={pt}/>}
      {state.phase === 'queued' && <span role="status">{pt ? 'A aguardar entrega…' : 'Waiting for delivery…'}</span>}
      {(recording || paused || state.phase === 'pausing') &&
        <Button variant="text" icon={paused ? <Mic size={18}/> : <Pause size={18}/>}
          aria-label={paused ? resumeLabel : pauseLabel} title={paused ? resumeLabel : pauseLabel} disabled={state.phase === 'pausing'}
          onClick={paused ? recorder.resume : recorder.pause}/>}
      <Button variant={state.viewOnce ? 'tonal' : 'text'} icon={<CircleDashed size={18}/>}
        aria-label={viewOnceLabel} aria-pressed={Boolean(state.viewOnce)} title={viewOnceLabel}
        disabled={locked || opening || state.phase === 'pausing' || state.sendAttempted} onClick={recorder.toggleViewOnce}/>
      <Button ref={sendButton} className="composer-send" variant="primary" circular
        icon={state.failure ? <RotateCw size={18}/> : <Send size={18}/>}
        aria-label={state.failure ? retryLabel : sendLabel} title={state.failure ? retryLabel : sendLabel}
        busy={locked} disabled={!canSend || opening || state.phase === 'pausing' || locked} onClick={recorder.send}/>
    </div>
  </div>;
}

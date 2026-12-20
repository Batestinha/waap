import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, DialogPanel } from '#ui';
import { Camera, ArrowLeftRight } from '../../components/ActionSymbols';
import { encodePhoto, freeCanvas, photoCanvas, photoSize, hdPhotoSide } from './photoFiles';

export function stopCamera(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
}

export async function openCamera(devices: MediaDevices | undefined, deviceId: string | undefined, signal: AbortSignal) {
  if (!devices?.getUserMedia) throw new DOMException('Camera unavailable', 'NotSupportedError');
  signal.throwIfAborted();
  const stream = await devices.getUserMedia({ audio: false, video: deviceId ? { deviceId: { exact: deviceId } } : true });
  if (signal.aborted) {
    stopCamera(stream);
    signal.throwIfAborted();
  }
  signal.addEventListener('abort', () => stopCamera(stream), { once: true });
  return stream;
}

export function cameraError(error: unknown, pt: boolean) {
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return pt
    ? 'Autoriza o acesso à câmara nas definições do browser e tenta novamente.'
    : 'Allow camera access in your browser settings, then try again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotSupportedError') return pt
    ? 'Não foi encontrada nenhuma câmara. Liga uma câmara ou escolhe uma fotografia.'
    : 'No camera was found. Connect a camera or choose a photo.';
  if (name === 'NotReadableError') return pt ? 'Fecha outras aplicações que estejam a usar a câmara e tenta novamente.'
    : 'Close other apps using the camera, then try again.';
  return pt ? 'Não foi possível abrir a câmara. Tenta novamente.' : 'Could not open the camera. Try again.';
}

export function ComposerCamera({ pt, onDismiss, onCapture }: { pt: boolean; onDismiss(): void; onCapture(file: File): void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>();
  const [currentId, setCurrentId] = useState<string>();
  const [failure, setFailure] = useState('');
  const [ready, setReady] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const captureSession = useRef<AbortController | null>(null);
  const previewStream = useRef<MediaStream | null>(null);
  const previewFailed = useCallback(() => {
    captureSession.current?.abort();
    previewStream.current = null;
    setReady(false);
    setFailure(pt ? 'Não foi possível mostrar a imagem da câmara.' : 'Could not show the camera preview.');
  }, [pt]);
  const attachPreview = useCallback(() => {
    const element = video.current;
    const stream = previewStream.current;
    if (!element || !stream || captureSession.current?.signal.aborted) return;
    try {
      element.srcObject = stream;
    } catch {
      previewFailed();
    }
  }, [previewFailed]);
  const setVideo = useCallback((element: HTMLVideoElement | null) => {
    if (video.current?.srcObject && video.current !== element) video.current.srcObject = null;
    video.current = element;
    attachPreview();
  }, [attachPreview]);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    const controller = new AbortController();
    captureSession.current = controller;
    setFailure('');
    setReady(false);
    setCapturing(false);
    const mediaDevices = navigator.mediaDevices;
    const hide = () => {
      if (document.visibilityState === 'hidden') {
        controller.abort();
        dismiss.current();
      }
    };
    document.addEventListener('visibilitychange', hide);
    hide();
    void openCamera(mediaDevices, deviceId, controller.signal).then(async stream => {
      if (controller.signal.aborted) return;
      previewStream.current = stream;
      attachPreview();
      try {
        const current = stream.getVideoTracks()[0]?.getSettings().deviceId ?? deviceId;
        const list = await mediaDevices?.enumerateDevices?.();
        if (!controller.signal.aborted) {
          setCurrentId(current);
          setDevices(list?.filter(item => item.kind === 'videoinput' && item.deviceId) ?? []);
        }
      } catch {
        if (!controller.signal.aborted) setDevices([]);
      }
    }, error => {
      if (!controller.signal.aborted) setFailure(cameraError(error, pt));
    });
    return () => {
      document.removeEventListener('visibilitychange', hide);
      controller.abort();
      previewStream.current = null;
      if (video.current?.srcObject) video.current.srcObject = null;
    };
  }, [attachPreview, deviceId, attempt, pt]);
  const takePhoto = async () => {
    const element = video.current;
    const signal = captureSession.current?.signal;
    if (!element?.videoWidth || !element.videoHeight || !signal || signal.aborted || capturing) return;
    setCapturing(true);
    const { width, height } = photoSize(element.videoWidth, element.videoHeight, hdPhotoSide);
    let canvas: HTMLCanvasElement | undefined;
    try {
      const surface = photoCanvas(width, height);
      canvas = surface.canvas;
      surface.context.drawImage(element, 0, 0, width, height);
      const photo = await encodePhoto(canvas, 'image/jpeg', 0.94);
      if (!signal.aborted) onCapture(new File([photo], pt ? 'Fotografia.jpg' : 'Photo.jpg', { type: photo.type }));
    } catch {
      if (!signal.aborted) setFailure(pt ? 'Não foi possível tirar a fotografia.' : 'Could not take the photo.');
    } finally {
      if (canvas) freeCanvas(canvas);
      if (!signal.aborted) setCapturing(false);
    }
  };
  return <DialogPanel open unmountOnClose title={pt ? 'Câmara' : 'Camera'} onDismiss={onDismiss} width={640}
    actions={<>
      {devices.length > 1 && <Button icon={<ArrowLeftRight size={16}/>} disabled={capturing} onClick={() => {
        const index = devices.findIndex(device => device.deviceId === currentId);
        setDeviceId(devices[(index + 1) % devices.length]?.deviceId);
      }}>{pt ? 'Mudar de câmara' : 'Switch camera'}</Button>}
      {!failure && <Button variant="primary" icon={<Camera size={18}/>} disabled={!ready} busy={capturing}
        onClick={() => void takePhoto()}>{pt ? 'Tirar fotografia' : 'Take photo'}</Button>}
    </>}>
    {failure && <Alert tone="error" title={failure}
      action={<Button onClick={() => setAttempt(value => value + 1)}>{pt ? 'Tentar novamente' : 'Retry'}</Button>}/>}
    {!ready && !failure && <p role="status">{pt ? 'A abrir a câmara…' : 'Opening camera…'}</p>}
    <video aria-label={pt ? 'Imagem da câmara' : 'Camera preview'} className="composer-camera-preview" hidden={Boolean(failure)}
      ref={setVideo} autoPlay muted playsInline onPlaying={() => setReady(true)}
      onError={() => { if (previewStream.current) previewFailed(); }}/>
  </DialogPanel>;
}

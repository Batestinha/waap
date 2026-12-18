import { encodeProfilePicture } from './encodeProfilePicture';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Alert, Button, DialogPanel, Slider, Space } from '#ui';

const formats = ['image/jpeg', 'image/png', 'image/webp'];

function PictureEditor({ file, disabled, close, apply }: {
  file: File; disabled: boolean; close: () => void; apply: (url: string) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [image, setImage] = useState<ImageBitmap>();
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [x, setX] = useState(50);
  const [y, setY] = useState(50);

  useEffect(() => {
    let cancelled = false;
    let bitmap: ImageBitmap | undefined;
    async function load() {
      try {
        if (file.type && !formats.includes(file.type)) throw new Error();
        bitmap = await createImageBitmap(file);
        if (cancelled) bitmap.close();
        else setImage(bitmap);
      } catch {
        if (!cancelled) setError('Could not open this picture. Choose a JPEG, PNG or WebP image.');
      }
    }
    void load();
    return () => { cancelled = true; bitmap?.close(); };
  }, [file]);

  useLayoutEffect(() => {
    if (!image) return;
    const context = canvas.current?.getContext('2d');
    if (!context) { setError('Picture editing is unavailable in this browser.'); return; }
    const edge = Math.min(image.width, image.height) / zoom;
    const size = context.canvas.width;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, size, size);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, (image.width - edge) * x / 100, (image.height - edge) * y / 100,
      edge, edge, 0, 0, size, size);
  }, [image, zoom, x, y]);

  function submit() {
    if (!canvas.current || !image || disabled) return;
    let url: string;
    try { url = encodeProfilePicture(canvas.current); }
    catch { setError('Could not prepare this picture. Try another image.'); return; }
    close();
    apply(url);
  }

  return <DialogPanel open title="Change picture" width={400} onDismiss={close}
    actions={<><Button onClick={close}>Cancel</Button>
      <Button variant="primary" disabled={!image || !!error || disabled} onClick={submit}>Apply</Button></>}>
    {error ? <Alert tone="error" title={error} /> : !image ? <div role="status">Preparing picture…</div> :
      <Space direction="vertical" className="full-width">
        <canvas ref={canvas} width={640} height={640} role="img" aria-label="Profile picture preview"
          style={{ display: 'block', width: 'min(100%, 240px, 35dvh)', height: 'auto', borderRadius: '50%', margin: 'auto' }} />
        <label>Zoom<Slider aria-label="Zoom" min={1} max={3} step={0.05} value={zoom} onChange={setZoom} /></label>
        <label>Horizontal position<Slider aria-label="Horizontal position" value={x} onChange={setX}
          disabled={zoom === 1 && image.width <= image.height} /></label>
        <label>Vertical position<Slider aria-label="Vertical position" value={y} onChange={setY}
          disabled={zoom === 1 && image.height <= image.width} /></label>
      </Space>}
  </DialogPanel>;
}

export function ProfilePicturePicker({ disabled, onApply }: { disabled: boolean; onApply: (url: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File>();
  return <>
    <input hidden ref={input} type="file" aria-label="Picture" accept={formats.join(',')} disabled={disabled}
      onChange={event => {
        setFile(event.target.files?.[0]);
        event.target.value = '';
      }} />
    <Button disabled={disabled} onClick={() => input.current?.click()}>Change picture</Button>
    {file && <PictureEditor file={file} disabled={disabled} close={() => setFile(undefined)} apply={onApply} />}
  </>;
}

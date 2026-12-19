import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Alert, Button, DialogPanel, Input, Segmented } from '#ui';
import { RotateCw, Undo2 } from '../../components/ActionSymbols';
import { cropRectangle, rotateClockwise, type CropRect, type Point } from './photoGeometry';
import { decodePhoto, encodePhoto, freeCanvas, hdPhotoSide, photoCanvas } from './photoFiles';

type Stroke = { kind: 'draw'; points: Point[]; color: string; width: number };
type Edit = Stroke | { kind: 'crop'; rect: CropRect } | { kind: 'rotate' } |
  { kind: 'text'; point: Point; color: string; text: string };

const cropCorners = [
  { name: 'top-left', right: false, bottom: false },
  { name: 'top-right', right: true, bottom: false },
  { name: 'bottom-left', right: false, bottom: true },
  { name: 'bottom-right', right: true, bottom: true },
] as const;

const colors = [
  { value: '#ffffff', en: 'White', pt: 'Branco' },
  { value: '#252525', en: 'Black', pt: 'Preto' },
  { value: '#f34c55', en: 'Red', pt: 'Vermelho' },
  { value: '#f5cb46', en: 'Yellow', pt: 'Amarelo' },
  { value: '#3b9eff', en: 'Blue', pt: 'Azul' }
];

function drawSegment(context: CanvasRenderingContext2D, start: Point, end: Point, stroke: Stroke) {
  context.strokeStyle = stroke.color;
  context.fillStyle = stroke.color;
  context.lineWidth = stroke.width;
  context.lineCap = 'round';
  context.beginPath();
  if (start === end) {
    context.arc(start.x, start.y, stroke.width / 2, 0, 2 * Math.PI);
    context.fill();
  } else {
    context.moveTo(start.x, start.y);
    context.lineTo(end.x, end.y);
    context.stroke();
  }
}

function paintEditor(source: HTMLCanvasElement, canvas: HTMLCanvasElement, edits: Edit[]) {
  canvas.width = source.width;
  canvas.height = source.height;
  const context = canvas.getContext('2d')!;
  context.drawImage(source, 0, 0);
  for (const edit of edits) {
    if (edit.kind === 'draw') {
      edit.points.forEach((point, index) => drawSegment(context, edit.points[index - 1] ?? point, point, edit));
    } else if (edit.kind === 'text') {
      context.fillStyle = edit.color;
      context.font = `bold ${Math.max(14, Math.round(Math.max(canvas.width, canvas.height) / 22))}px sans-serif`;
      context.textBaseline = 'middle';
      context.fillText(edit.text, Math.min(edit.point.x, canvas.width * 0.9), edit.point.y, Math.max(1, canvas.width - edit.point.x));
    } else {
      const area = edit.kind === 'crop' ? edit.rect : rotateClockwise(canvas.width, canvas.height);
      const scratch = photoCanvas(area.width, area.height);
      try {
        if ('transform' in area) {
          scratch.context.setTransform(...area.transform);
          scratch.context.drawImage(canvas, 0, 0);
        } else {
          scratch.context.drawImage(canvas, area.x, area.y, area.width, area.height, 0, 0, area.width, area.height);
        }
        canvas.width = area.width;
        canvas.height = area.height;
        context.drawImage(scratch.canvas, 0, 0);
      } finally {
        freeCanvas(scratch.canvas);
      }
    }
  }
}

export default function ComposerPhotoEditor({ file, pt, onDismiss, onDone, onUnreadable }: {
  file: File; pt: boolean; onDismiss(): void; onDone(file: File): void; onUnreadable(): void;
}) {
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const latestUnreadable = useRef(onUnreadable);
  latestUnreadable.current = onUnreadable;
  const [source, setSource] = useState<HTMLCanvasElement>();
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [edits, setEdits] = useState<Edit[]>([]);
  const [mode, setMode] = useState('crop');
  const [crop, setCrop] = useState<CropRect>();
  const [color, setColor] = useState('#f34c55');
  const [width, setWidth] = useState('medium');
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const gesture = useRef<{ id: number; start: Point; stroke?: Stroke; offset?: Point } | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    let decoded: HTMLCanvasElement | undefined;
    void decodePhoto(file, hdPhotoSide).then(canvas => {
      if (controller.signal.aborted) freeCanvas(canvas);
      else {
        decoded = canvas;
        setSource(canvas);
      }
    }).catch(() => { if (!controller.signal.aborted) latestUnreadable.current(); });
    return () => {
      controller.abort();
      if (decoded) freeCanvas(decoded);
    };
  }, [file]);
  useLayoutEffect(() => {
    if (!source || !canvas) return;
    paintEditor(source, canvas, edits);
    setSize({ width: canvas.width, height: canvas.height });
    return () => freeCanvas(canvas);
  }, [source, edits, canvas]);

  const add = (edit: Edit) => {
    setCrop(undefined);
    setEdits(items => [...items, edit]);
  };
  const applyCrop = () => { if (crop) add({ kind: 'crop', rect: crop }); };
  const pointFor = (event: PointerEvent, element: HTMLCanvasElement) => {
    const box = element.getBoundingClientRect();
    return {
      x: (event.clientX - box.left) * size.width / box.width,
      y: (event.clientY - box.top) * size.height / box.height,
    };
  };
  const resizeCrop = (event: PointerEvent, corner: typeof cropCorners[number]) => {
    if (!canvas || !crop || saving || event.button !== 0 || gesture.current) return;
    event.preventDefault();
    const pointer = pointFor(event, canvas);
    const start = { x: crop.x + (corner.right ? 0 : crop.width), y: crop.y + (corner.bottom ? 0 : crop.height) };
    const offset = {
      x: crop.x + (corner.right ? crop.width : 0) - pointer.x,
      y: crop.y + (corner.bottom ? crop.height : 0) - pointer.y,
    };
    canvas.setPointerCapture(event.pointerId);
    gesture.current = { id: event.pointerId, start, offset };
  };
  const placeText = (point: Point) => {
    if (text.trim()) {
      add({ kind: 'text', point, color, text: text.trim() });
      setText('');
    }
  };
  const done = async () => {
    const signal = lifetime.current?.signal;
    if (!canvas || !source || !signal || saving) return;
    if (!edits.length && !crop) { onDone(file); return; }
    setSaving(true);
    setError(false);
    let output = canvas;
    try {
      if (crop) {
        const cropped = photoCanvas(crop.width, crop.height);
        output = cropped.canvas;
        cropped.context.drawImage(canvas, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
      }
      const blob = await encodePhoto(output, 'image/png');
      if (!signal.aborted) onDone(new File([blob], file.name.replace(/\.[^.]+$/, '') + '.png', { type: blob.type }));
    } catch {
      if (!signal.aborted) { setError(true); setSaving(false); }
    } finally {
      if (output !== canvas) freeCanvas(output);
    }
  };
  return <DialogPanel open unmountOnClose title={pt ? 'Editar fotografia' : 'Edit photo'} className="composer-photo-dialog" width={820}
    onDismiss={() => { if (!saving) onDismiss(); }} actions={<>
      <Button disabled={saving} onClick={onDismiss}>{pt ? 'Cancelar' : 'Cancel'}</Button>
      <Button variant="primary" busy={saving} disabled={!source} onClick={() => void done()}>{pt ? 'Concluído' : 'Done'}</Button>
    </>}>
    {!source && <p role="status">{pt ? 'A abrir a fotografia…' : 'Opening photo…'}</p>}
    {error && <Alert tone="error" title={pt ? 'Não foi possível guardar a fotografia.' : 'Could not save the photo.'}/>}
    <div className="composer-photo-tools">
      <Segmented value={mode} onChange={next => { setCrop(undefined); setMode(next); }} options={[
        { value: 'crop', label: pt ? 'Recortar' : 'Crop' }, { value: 'draw', label: pt ? 'Desenhar' : 'Draw' },
        { value: 'text', label: pt ? 'Texto' : 'Text' }
      ]}/>
      <Button icon={<RotateCw size={16}/>} disabled={!source || saving} onClick={() => add({ kind: 'rotate' })}>
        {pt ? 'Rodar 90°' : 'Rotate 90°'}
      </Button>
      <Button icon={<Undo2 size={16}/>} disabled={(!edits.length && !crop) || saving} onClick={() => {
        if (crop) setCrop(undefined);
        else setEdits(items => items.slice(0, -1));
      }}>{pt ? 'Desfazer' : 'Undo'}</Button>
    </div>
    {mode === 'crop' && <div className="composer-photo-tools">
      <Button size="small" disabled={!crop || saving} onClick={applyCrop}>{pt ? 'Aplicar recorte' : 'Apply crop'}</Button>
      <small id="composer-crop-help">{pt ? 'Arrasta para recortar.' : 'Drag to crop.'}
        <span className="composer-crop-keys">{pt ? ' Usa as setas para mover e Shift + setas para redimensionar.'
          : ' Use arrow keys to move and Shift + arrows to resize.'}</span>
      </small>
    </div>}
    {mode !== 'crop' && <div className="composer-photo-tools">
      {colors.map(item => <Button key={item.value} size="small" aria-label={pt ? item.pt : item.en}
        aria-pressed={color === item.value} onClick={() => setColor(item.value)}
        icon={<span className="composer-photo-swatch" style={{ backgroundColor: item.value }}/>}/>)}
      {mode === 'draw' ? <Segmented value={width} onChange={setWidth} options={[
        { value: 'thin', label: pt ? 'Fino' : 'Thin' }, { value: 'medium', label: pt ? 'Médio' : 'Medium' },
        { value: 'thick', label: pt ? 'Grosso' : 'Thick' }
      ]}/> : <Input aria-label={pt ? 'Texto na fotografia' : 'Text on photo'} value={text} maxLength={100}
        placeholder={pt ? 'Escreve e toca na fotografia' : 'Type, then tap the photo'}
        onChange={event => setText(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && source && !saving) placeText({ x: size.width * 0.1, y: size.height / 2 });
        }}/>}
    </div>}
    <div className="composer-photo-stage">
      <div className="composer-photo-image" style={{ width: `min(100%, calc(var(--photo-editor-height) * ${size.width / size.height}))` }}>
        <canvas aria-label={pt ? 'Fotografia para editar' : 'Photo to edit'} aria-describedby={mode === 'crop' ? 'composer-crop-help' : undefined}
          ref={setCanvas} tabIndex={0} style={{ visibility: source ? undefined : 'hidden' }}
          onPointerDown={event => {
            if (!source || saving || event.button !== 0 || gesture.current) return;
            const point = pointFor(event, event.currentTarget);
            if (mode === 'text') { placeText(point); return; }
            event.currentTarget.setPointerCapture(event.pointerId);
            const stroke: Stroke | undefined = mode === 'draw' ? { kind: 'draw', points: [point], color,
              width: Math.max(2, Math.max(size.width, size.height) / ({ thin: 300, medium: 125, thick: 60 }[width] ?? 125)) } : undefined;
            gesture.current = stroke ? { id: event.pointerId, start: point, stroke } : { id: event.pointerId, start: point };
            if (stroke) drawSegment(event.currentTarget.getContext('2d')!, point, point, stroke);
            else setCrop(cropRectangle(point, point, size.width, size.height));
          }}
          onPointerMove={event => {
            const active = gesture.current;
            if (active?.id !== event.pointerId) return;
            const point = pointFor(event, event.currentTarget);
            if (active.stroke) {
              const { stroke } = active;
              drawSegment(event.currentTarget.getContext('2d')!, stroke.points.at(-1)!, point, stroke);
              stroke.points.push(point);
            } else {
              const end = active.offset ? { x: point.x + active.offset.x, y: point.y + active.offset.y } : point;
              setCrop(cropRectangle(active.start, end, size.width, size.height));
            }
          }}
          onLostPointerCapture={event => {
            const active = gesture.current;
            if (active?.id !== event.pointerId) return;
            gesture.current = null;
            if (active.stroke) add(active.stroke);
          }}
          onKeyDown={event => {
            if (mode !== 'crop' || !source || saving) return;
            if (event.key === 'Enter' && crop) { event.preventDefault(); applyCrop(); return; }
            const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
            if (!delta) return;
            event.preventDefault();
            const area = crop ?? cropRectangle({ x: size.width * 0.1, y: size.height * 0.1 },
              { x: size.width * 0.9, y: size.height * 0.9 }, size.width, size.height);
            const step = Math.max(1, Math.round(Math.min(size.width, size.height) / 40));
            const dx = delta[0]! * step;
            const dy = delta[1]! * step;
            const x = event.shiftKey ? area.x : Math.max(0, Math.min(size.width - area.width, area.x + dx));
            const y = event.shiftKey ? area.y : Math.max(0, Math.min(size.height - area.height, area.y + dy));
            const end = { x: x + Math.max(1, area.width + (event.shiftKey ? dx : 0)),
              y: y + Math.max(1, area.height + (event.shiftKey ? dy : 0)) };
            setCrop(cropRectangle({ x, y }, end, size.width, size.height));
          }}/>
        {crop && <div className="composer-photo-crop" style={{ left: `${100 * crop.x / size.width}%`, top: `${100 * crop.y / size.height}%`,
          width: `${100 * crop.width / size.width}%`, height: `${100 * crop.height / size.height}%` }}>
          {cropCorners.map(corner => <span key={corner.name} aria-hidden="true" className="composer-crop-handle"
            data-corner={corner.name} onPointerDown={event => resizeCrop(event, corner)}/>)}
        </div>}
      </div>
    </div>
  </DialogPanel>;
}

import { useEffect, useRef, useState } from 'react';
import { Avatar, Button, Select, Slider, Space, Typography } from '@m3/ui';
import { useOptionalPageData } from '../../app/hooks';
import { errorMessage, withQueryParams } from '../../api/client';
import type { JsonRecord } from '../../components/value';
import type { GroupSummary } from './GroupsPage';

export function GroupPhotoInput(props: { disabled: boolean; onChange: (value: unknown) => void }) {
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [horizontal, setHorizontal] = useState(50);
  const [vertical, setVertical] = useState(50);
  const fileInput = useRef<HTMLInputElement>(null);
  const source = useRef<ImageBitmap | undefined>(undefined);
  const loadGeneration = useRef(0);

  useEffect(() => () => {
    loadGeneration.current++;
    source.current?.close();
    source.current = undefined;
  }, []);

  function crop(scale: number, x: number, y: number) {
    const bitmap = source.current;
    if (!bitmap) return;
    try {
      const canvas = document.createElement('canvas');
      const drawing = canvas.getContext('2d');
      if (!drawing) throw new Error('Image editing is unavailable in this browser.');
      const edge = Math.min(bitmap.width, bitmap.height) / scale;
      let jpeg = '';
      for (const size of [640, 480, 320, 256, 192]) {
        canvas.width = canvas.height = size;
        drawing.fillStyle = '#ffffff';
        drawing.fillRect(0, 0, size, size);
        drawing.drawImage(bitmap, (bitmap.width - edge) * x / 100, (bitmap.height - edge) * y / 100, edge, edge, 0, 0, size, size);
        jpeg = canvas.toDataURL('image/jpeg', 0.8);
        if (jpeg.length < 61_440) break;
      }
      if (jpeg.length >= 61_440) throw new Error('Choose a smaller photo.');
      props.onChange({ photo: jpeg.slice(jpeg.indexOf(',') + 1) });
      setPreview(jpeg);
      setError('');
    } catch (error) {
      props.onChange({});
      setPreview('');
      setError(errorMessage(error));
    }
  }

  async function prepare(file: File) {
    const generation = ++loadGeneration.current;
    setLoading(true);
    setError('');
    setPreview('');
    source.current?.close();
    source.current = undefined;
    props.onChange({});
    try {
      if (file.size > 12 * 1024 * 1024) throw new Error('Choose an image smaller than 12 MB.');
      const bitmap = await createImageBitmap(file);
      if (generation !== loadGeneration.current) { bitmap.close(); return; }
      source.current = bitmap;
      setZoom(1);
      setHorizontal(50);
      setVertical(50);
      crop(1, 50, 50);
    } catch (error) {
      if (generation === loadGeneration.current) setError(errorMessage(error));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }

  return <Space direction="vertical" className="full-width">
    <input ref={fileInput} hidden type="file" accept="image/jpeg,image/png,image/webp"
      onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) void prepare(file);
      }} />
    {preview ? <>
      <Avatar src={preview} size={88} alt="Group photo preview" />
      <label>Zoom <Slider aria-label="Crop zoom" min={1} max={3} step={0.05} value={zoom}
        onChange={value => setZoom(value)} onChangeComplete={value => crop(value, horizontal, vertical)} /></label>
      <label>Horizontal position <Slider aria-label="Horizontal crop position" value={horizontal}
        onChange={setHorizontal} onChangeComplete={value => crop(zoom, value, vertical)} /></label>
      <label>Vertical position <Slider aria-label="Vertical crop position" value={vertical}
        onChange={setVertical} onChangeComplete={value => crop(zoom, horizontal, value)} /></label>
    </> : null}
    <Space>
      <Button disabled={props.disabled} loading={loading} onClick={() => fileInput.current?.click()}>Choose photo</Button>
      <Button disabled={props.disabled || loading} onClick={() => {
        source.current?.close();
        source.current = undefined;
        setPreview('');
        props.onChange({ remove: true });
      }}>Remove photo</Button>
    </Space>
    {error ? <Typography.Text type="danger">{error}</Typography.Text> : null}
  </Space>;
}

export function NativeTargetPicker(props: {
  kind: 'message' | 'group';
  runtimeBindingId: string | undefined;
  chatId: string;
  disabled: boolean;
  onChange: (value: string | undefined) => void;
}) {
  const [load, setLoad] = useState(false);
  const bindingId = props.runtimeBindingId;
  const path = bindingId && load
    ? props.kind === 'message'
      ? withQueryParams('/api/v1/chat/archive/messages', { runtimeBindingId: bindingId, chatId: props.chatId, pageSize: 100 })
      : withQueryParams('/api/v1/groups/tree', { runtimeBindingId: bindingId })
    : null;
  const result = useOptionalPageData<{ items?: JsonRecord[]; standaloneGroups?: GroupSummary[] }>(path, 0, () => undefined);
  const options = props.kind === 'message'
    ? (result.data?.items ?? []).flatMap(row => {
        if (typeof row.waMsgId !== 'string') return [];
        const title = typeof row.bodyPreview === 'string' ? row.bodyPreview : 'Message';
        return [{ value: row.waMsgId, label: [title, row.timestamp ?? row.waMsgId].join(' · ') }];
      })
    : (result.data?.standaloneGroups ?? []).filter(group =>
        group.chatId !== props.chatId && group.latestCapability?.botIsAdmin
      ).map(group => ({ value: group.chatId, label: [group.displayName, group.chatId].join(' · ') }));
  const label = props.kind === 'message' ? 'Message' : 'Group';
  return <>
    <Select disabled={props.disabled} aria-label={label} placeholder={'Choose a ' + label.toLowerCase()}
      showSearch allowClear optionFilterProp="label" options={options} loading={result.loading}
      onFocus={() => setLoad(true)} onChange={props.onChange} />
    {result.error ? <Typography.Text type="danger">{result.error}</Typography.Text> : null}
  </>;
}

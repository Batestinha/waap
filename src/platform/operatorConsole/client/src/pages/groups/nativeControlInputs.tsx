import { useRef, useState } from 'react';
import { Avatar, Button, Select, Space, Typography } from 'antd';
import { useOptionalPageData } from '../../app/hooks';
import { errorMessage, withQueryParams } from '../../api/client';
import type { JsonRecord } from '../../components/value';
import type { GroupSummary } from './GroupsPage';

export function GroupPhotoInput(props: { disabled: boolean; onChange: (value: unknown) => void }) {
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  async function prepare(file: File) {
    setLoading(true);
    setError('');
    props.onChange({});
    try {
      if (file.size > 12 * 1024 * 1024) throw new Error('Choose an image smaller than 12 MB.');
      const bitmap = await createImageBitmap(file);
      try {
        const canvas = document.createElement('canvas');
        const drawing = canvas.getContext('2d');
        if (!drawing) throw new Error('Image editing is unavailable in this browser.');
        const edge = Math.min(bitmap.width, bitmap.height);
        let jpeg = '';
        for (const size of [640, 480, 320, 256, 192]) {
          canvas.width = canvas.height = size;
          drawing.fillStyle = '#ffffff';
          drawing.fillRect(0, 0, size, size);
          drawing.drawImage(bitmap, (bitmap.width - edge) / 2, (bitmap.height - edge) / 2, edge, edge, 0, 0, size, size);
          jpeg = canvas.toDataURL('image/jpeg', 0.8);
          if (jpeg.length < 61_440) break;
        }
        if (jpeg.length >= 61_440) throw new Error('Choose a smaller photo.');
        props.onChange({ photo: jpeg.slice(jpeg.indexOf(',') + 1) });
        setPreview(jpeg);
      } finally {
        bitmap.close();
      }
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }

  return <Space direction="vertical">
    <input ref={fileInput} hidden type="file" accept="image/jpeg,image/png,image/webp"
      onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) void prepare(file);
      }} />
    {preview ? <Avatar src={preview} size={88} alt="Group photo preview" /> : null}
    <Space>
      <Button disabled={props.disabled} loading={loading} onClick={() => fileInput.current?.click()}>Choose photo</Button>
      <Button disabled={props.disabled || loading} onClick={() => { setPreview(''); props.onChange({ remove: true }); }}>Remove photo</Button>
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

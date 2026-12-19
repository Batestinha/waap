import { PicturePicker } from '../../components/PicturePicker';
import { useState } from 'react';
import { Avatar, Button, ComboBox, Space, BodyText } from '#ui';
import { useOptionalPageData } from '../../app/hooks';
import { withQueryParams } from '../../api/client';
import type { JsonRecord } from '../../components/value';
import type { GroupSummary } from './GroupsPage';

export function GroupPhotoInput(props: { disabled: boolean; onChange: (value: unknown) => void }) {
  const [preview, setPreview] = useState('');
  return <Space direction="vertical" className="full-width">
    {preview && <Avatar src={preview} size={88} alt="Group photo preview" />}
    <Space wrap>
      <PicturePicker label="Choose photo" disabled={props.disabled} onApply={({ url, base64 }) => {
        setPreview(url);
        props.onChange({ photo: base64 });
      }} />
      <Button disabled={props.disabled} onClick={() => {
        setPreview('');
        props.onChange({ remove: true });
      }}>Remove photo</Button>
    </Space>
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
    <ComboBox disabled={props.disabled} aria-label={label} placeholder={'Choose a ' + label.toLowerCase()}
      searchable clearable searchField="label" options={options} loading={result.loading}
      onFocus={() => setLoad(true)} onChange={props.onChange} />
    {result.error ? <BodyText type="danger">{result.error}</BodyText> : null}
  </>;
}

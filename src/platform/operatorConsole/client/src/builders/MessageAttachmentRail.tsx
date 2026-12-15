import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Collapse, Dropdown, Input, InputNumber, Select, Space, Typography } from '@m3/ui';
import { api, errorMessage, withQueryParams } from '../api/client';
import { FavoriteStickerPicker } from '../pages/whatsapp/FavoriteStickerPicker';
import {
  messageSlotPlacements,
  type MessageSlotAttachment,
  type MessageSlotKind,
  type MessageSlotPlacement
} from '../../../../../../packages/plugin-sdk/src/message-slot';
import { attachmentPreviewItems, type AttachmentPreviewItem } from './attachmentPreview';

const KINDS: Array<{ kind: MessageSlotKind; label: string; accept?: string; sticker?: boolean; file?: boolean }> = [
  { kind: 'image', label: 'Photo', accept: 'image/*', file: true },
  { kind: 'video', label: 'Video', accept: 'video/*', file: true },
  { kind: 'gif', label: 'GIF', accept: 'image/gif,video/*', file: true },
  { kind: 'document', label: 'Document', file: true },
  { kind: 'audio', label: 'Audio', accept: 'audio/*', file: true },
  { kind: 'voice', label: 'Voice note', accept: 'audio/*', file: true },
  { kind: 'video-note', label: 'Video note', accept: 'video/*', file: true },
  { kind: 'sticker', label: 'Sticker', accept: 'image/*', sticker: true, file: true },
  { kind: 'sticker-pack', label: 'Sticker pack', accept: 'image/*', sticker: true, file: true },
  { kind: 'location', label: 'Location pin' },
  { kind: 'contacts', label: 'Contact card' },
  { kind: 'poll', label: 'Poll' },
  { kind: 'event', label: 'Event' }
];

const PLACEMENT_LABEL: Record<MessageSlotPlacement, string> = {
  coupled: 'Coupled',
  before: 'Before',
  after: 'After'
};

interface StoredFile { id: string; filename: string; mimeType: string }

export function MessageAttachmentRail(props: { runtimeBindingId: string; scopeId: string; slotKey: string }) {
  const [rows, setRows] = useState<MessageSlotAttachment[]>([]);
  const [saved, setSaved] = useState('[]');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showFavourites, setShowFavourites] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const pending = useRef<{ kind: MessageSlotKind; sticker: boolean; pack: boolean } | null>(null);
  const dirty = JSON.stringify(rows) !== saved;

  useEffect(() => {
    let active = true;
    setError('');
    void api<{ attachments: MessageSlotAttachment[] }>(withQueryParams('/api/v1/operator-console/message-attachments', {
      runtimeBindingId: props.runtimeBindingId,
      slotKey: props.slotKey,
      ...(props.scopeId ? { scopeId: props.scopeId } : {})
    })).then(result => {
      if (!active) return;
      setRows(result.attachments);
      setSaved(JSON.stringify(result.attachments));
    }).catch(cause => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [props.runtimeBindingId, props.scopeId, props.slotKey]);

  const upload = async (file: File, sticker: boolean): Promise<StoredFile> => api<StoredFile>(withQueryParams('/api/v1/whatsapp/attachments', {
    runtimeBindingId: props.runtimeBindingId,
    filename: file.name,
    mimeType: (file.type || 'application/octet-stream').split(';')[0] ?? 'application/octet-stream',
    durable: 'true',
    ...(sticker ? { sticker: 'true' } : {})
  }), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });

  const addFiles = async (files: File[]) => {
    const choice = pending.current;
    pending.current = null;
    if (!choice || !files.length) return;
    setBusy(true); setError('');
    try {
      const stored: StoredFile[] = [];
      for (const file of files) stored.push(await upload(file, choice.sticker));
      const first = stored[0]!;
      setRows(current => [...current, choice.pack ? {
        id: crypto.randomUUID(),
        kind: 'sticker-pack',
        placement: 'after',
        packName: 'Stickers',
        packMediaIds: stored.map(file => file.id),
        filename: stored.map(file => file.filename).join(', ')
      } : {
        id: crypto.randomUUID(),
        kind: choice.kind,
        placement: messageSlotPlacements({ kind: choice.kind })[0] ?? 'after',
        mediaId: first.id,
        filename: first.filename,
        mimeType: first.mimeType
      }]);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };

  const addKind = (kind: MessageSlotKind) => {
    const choice = KINDS.find(item => item.kind === kind);
    if (choice?.file) {
      pending.current = { kind, sticker: Boolean(choice.sticker), pack: kind === 'sticker-pack' };
      if (fileRef.current) {
        fileRef.current.accept = choice.accept ?? '';
        fileRef.current.multiple = kind === 'sticker-pack';
        fileRef.current.value = '';
        fileRef.current.click();
      }
      return;
    }
    setRows(current => [...current, {
      id: crypto.randomUUID(),
      kind,
      placement: messageSlotPlacements({ kind })[0] ?? 'after',
      ...(kind === 'contacts' ? { contacts: [{ name: '', phone: '' }] } : {}),
      ...(kind === 'poll' ? { pollQuestion: '', pollOptions: ['', ''] } : {}),
      ...(kind === 'event' ? { eventTitle: '', eventStartsAt: '', eventTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {})
    }]);
  };

  const save = async () => {
    setBusy(true); setError('');
    try {
      const attachments = rows.map(row => {
        if (row.kind === 'poll') return { ...row, pollOptions: (row.pollOptions ?? []).map(option => option.trim()).filter(Boolean) };
        if (row.kind !== 'event') return row;
        return {
          ...row,
          ...(row.eventStartsAt ? { eventStartsAt: new Date(row.eventStartsAt).toISOString() } : {}),
          ...(row.eventEndsAt ? { eventEndsAt: new Date(row.eventEndsAt).toISOString() } : {})
        };
      });
      const result = await api<{ attachments: MessageSlotAttachment[] }>('/api/v1/operator-console/message-attachments', {
        method: 'PUT',
        bodyJson: {
          runtimeBindingId: props.runtimeBindingId,
          slotKey: props.slotKey,
          ...(props.scopeId ? { scopeId: props.scopeId } : {}),
          attachments
        }
      });
      setRows(result.attachments);
      setSaved(JSON.stringify(result.attachments));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };

  const patch = (id: string, next: Partial<MessageSlotAttachment>) => setRows(current => current.map(row => row.id === id ? { ...row, ...next } : row));

  return <Space direction="vertical" className="full-width" size="small">
    <Typography.Text strong>WhatsApp attachments</Typography.Text>
    <Typography.Text type="secondary">Coupled files use this text as their caption. Stickers, voice notes, and video notes are sent before or after the text.</Typography.Text>
    <input ref={fileRef} type="file" hidden onChange={event => void addFiles([...(event.target.files ?? [])])} />
    {rows.map((row, index) => {
      const placements = messageSlotPlacements(row);
      const previews = attachmentPreviewItems(props.runtimeBindingId, row, mediaId => withQueryParams(`/api/v1/whatsapp/attachments/${mediaId}`, { runtimeBindingId: props.runtimeBindingId }));
      return <Space key={row.id} direction="vertical" className="full-width" size="small">
        {previews.length ? <div className="attachment-previews">{previews.map(item => <AttachmentPreview key={item.id} item={item} />)}</div> : null}
        <Space wrap>
          <Typography.Text>{KINDS.find(item => item.kind === row.kind)?.label ?? row.kind}{row.filename ? `: ${row.filename}` : ''}</Typography.Text>
          <Select<MessageSlotPlacement> aria-label="Placement" value={placements.includes(row.placement) ? row.placement : (placements[0] ?? 'after')}
            options={placements.map(value => ({ value, label: PLACEMENT_LABEL[value] }))}
            onChange={value => patch(row.id, { placement: value })} />
          <Button size="small" disabled={index === 0} onClick={() => setRows(current => move(current, index, -1))}>Up</Button>
          <Button size="small" disabled={index === rows.length - 1} onClick={() => setRows(current => move(current, index, 1))}>Down</Button>
          <Button size="small" danger onClick={() => setRows(current => current.filter(item => item.id !== row.id))}>Remove</Button>
        </Space>
        {row.kind === 'video-note' ? <Typography.Text type="secondary">Sent as a video message.</Typography.Text> : null}
        {(row.kind === 'image' || row.kind === 'video' || row.kind === 'voice') ? <Checkbox checked={Boolean(row.viewOnce)} onChange={event => patch(row.id, { viewOnce: event.target.checked, placement: event.target.checked && row.kind === 'voice' ? 'after' : row.placement })}>View once</Checkbox> : null}
        {row.kind === 'sticker-pack' ? <Input aria-label="Sticker pack name" value={row.packName ?? ''} maxLength={128} onChange={event => patch(row.id, { packName: event.target.value })} /> : null}
        {row.kind === 'location' ? <Space wrap>
          <InputNumber aria-label="Latitude" placeholder="Latitude" min={-90} max={90} value={row.latitude ?? null} onChange={value => patch(row.id, { latitude: typeof value === 'number' ? value : undefined })} />
          <InputNumber aria-label="Longitude" placeholder="Longitude" min={-180} max={180} value={row.longitude ?? null} onChange={value => patch(row.id, { longitude: typeof value === 'number' ? value : undefined })} />
          <Input aria-label="Place name" placeholder="Place name" value={row.placeName ?? ''} onChange={event => patch(row.id, { placeName: event.target.value })} />
        </Space> : null}
        {row.kind === 'contacts' ? <Space direction="vertical">
          {(row.contacts ?? []).map((contact, contactIndex) => <Space key={contactIndex} wrap>
            <Input aria-label="Contact name" placeholder="Name" value={contact.name} onChange={event => patch(row.id, { contacts: replaceContact(row, contactIndex, { ...contact, name: event.target.value }) })} />
            <Input aria-label="Contact number" placeholder="Number" value={contact.phone} onChange={event => patch(row.id, { contacts: replaceContact(row, contactIndex, { ...contact, phone: event.target.value }) })} />
          </Space>)}
          <Button size="small" onClick={() => patch(row.id, { contacts: [...(row.contacts ?? []), { name: '', phone: '' }] })}>Add contact</Button>
        </Space> : null}
        {row.kind === 'poll' ? <Space direction="vertical" className="full-width">
          <Input aria-label="Poll question" placeholder="Question" value={row.pollQuestion ?? ''} onChange={event => patch(row.id, { pollQuestion: event.target.value })} />
          <Input.TextArea aria-label="Poll options" placeholder="One option per line" value={(row.pollOptions ?? []).join('\n')} onChange={event => patch(row.id, { pollOptions: event.target.value.split('\n') })} />
          <Checkbox checked={Boolean(row.pollMultiple)} onChange={event => patch(row.id, { pollMultiple: event.target.checked })}>Allow multiple answers</Checkbox>
        </Space> : null}
        {row.kind === 'event' ? <Space direction="vertical" className="full-width">
          <Input aria-label="Event title" placeholder="Title" value={row.eventTitle ?? ''} onChange={event => patch(row.id, { eventTitle: event.target.value })} />
          <Input aria-label="Event start" type="datetime-local" value={localInput(row.eventStartsAt)} onChange={event => patch(row.id, { eventStartsAt: event.target.value })} />
          <Input aria-label="Event description" placeholder="Description" value={row.eventDescription ?? ''} onChange={event => patch(row.id, { eventDescription: event.target.value })} />
        </Space> : null}
      </Space>;
    })}
    <Space wrap>
      <Dropdown trigger={['click']} menu={{ items: [
        ...KINDS.map(item => ({ key: item.kind, label: item.label, onClick: () => addKind(item.kind) })),
        { key: 'favourite', label: 'Favourite sticker', onClick: () => setShowFavourites(value => !value) }
      ] }}>
        <Button disabled={busy || rows.length >= 30}>Add attachment</Button>
      </Dropdown>
    </Space>
    {showFavourites ? <Collapse defaultActiveKey={['favourites']} items={[{ key: 'favourites', label: 'Favourite stickers', children: <FavoriteStickerPicker runtimeBindingId={props.runtimeBindingId} onPick={async id => {
      setBusy(true);
      try {
        const stored = await api<StoredFile>(`/api/v1/whatsapp/stickers/favorites/${encodeURIComponent(id)}/attachment`, { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, durable: true } });
        setRows(current => [...current, { id: crypto.randomUUID(), kind: 'sticker', placement: 'after', mediaId: stored.id, filename: stored.filename, mimeType: stored.mimeType }]);
      } finally { setBusy(false); }
    }} /> }]} /> : null}
    {error ? <Alert type="error" message={error} /> : null}
    <Button type="primary" disabled={!dirty || busy} loading={busy} onClick={() => void save()}>{dirty ? 'Save attachments' : 'Attachments saved'}</Button>
  </Space>;
}

function AttachmentPreview(props: { item: AttachmentPreviewItem }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Typography.Text type="secondary">Preview unavailable</Typography.Text>;
  if (props.item.kind === 'audio') return <audio className="attachment-audio" controls src={props.item.url} aria-label={props.item.label} onError={() => setFailed(true)} />;
  if (props.item.kind === 'video') return <video className="attachment-preview" muted playsInline preload="metadata" src={props.item.url} aria-label={props.item.label} onError={() => setFailed(true)} />;
  return <img className="attachment-preview" src={props.item.url} alt={props.item.label} onError={() => setFailed(true)} />;
}

function move<T>(rows: T[], index: number, delta: number): T[] {
  const next = [...rows];
  const [row] = next.splice(index, 1);
  if (row) next.splice(index + delta, 0, row);
  return next;
}

function replaceContact(row: MessageSlotAttachment, index: number, contact: { name: string; phone: string }) {
  return (row.contacts ?? []).map((item, itemIndex) => itemIndex === index ? contact : item);
}

function localInput(value: string | undefined): string {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(value) && !value.endsWith('Z')) return value.slice(0, 16);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

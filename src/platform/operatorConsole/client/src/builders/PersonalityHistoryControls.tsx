import { useState } from 'react';
import { Alert, Button, Checkbox, Input, List, Popconfirm, Space, Tag, Typography } from 'antd';
import { History, Search, Undo2 } from 'lucide-react';
import { PERSONALITY_HISTORY_GROUP_LIMIT, type ConsolePersonalityState, type PersonalityHistoryCursor,
  type PersonalitySeedExample, type PersonalitySeedPreview } from '../../../types';
import { api, errorMessage } from '../api/client';
import { StringListInput } from '../components/SchemaForm';

const kindLabel: Record<PersonalitySeedExample['kind'], string> = {
  term: 'Group definition', feedback: 'Feedback on assistant reply', reaction: 'Reaction to assistant reply',
  unverified: 'Bot account reply · assistant authorship unverified'
};
type Props = {
  state: ConsolePersonalityState; endpoint: string; disabled: boolean;
  change: (mode: string, extra: Record<string, unknown>) => Promise<boolean>;
};
export function PersonalityHistoryControls({ state, endpoint, disabled, change }: Props) {
  const [open, setOpen] = useState(false);
  const groups = state.historyGroupIds;
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(() => new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10));
  const [through, setThrough] = useState(today);
  const [preview, setPreview] = useState<PersonalitySeedPreview>();
  const [cursor, setCursor] = useState<PersonalityHistoryCursor[]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const busy = disabled || pending;
  const filter = { groupIds: groups, from, through, cursor };
  const valid = groups.length > 0 && Boolean(from && through) && from <= through && through <= today &&
    Date.parse(through) - Date.parse(from) < 366 * 86400000;
  function clear() {
    setPreview(undefined);
    setCursor(undefined);
    setSelected([]);
    setError('');
  }
  async function inspect(page?: PersonalityHistoryCursor[]) {
    clear();
    setCursor(page);
    setPending(true);
    try {
      setPreview(await api<PersonalitySeedPreview>(endpoint, { method: 'POST', bodyJson: {
        scopeId: state.scope.id, botIdentityId: state.bot.identityId, expected: state.expected, filter: { ...filter, cursor: page }
      } }));
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setPending(false); }
  }
  async function apply() {
    if (await change('IMPORT', { filter, selected, confirm: true })) {
      setSelected([]);
      setPreview(old => old && { ...old, examples: old.examples.map(e => selected.includes(e.id) ? { ...e, alreadyCounted: true } : e) });
    }
  }
  return <Space direction="vertical" size="middle" className="full-width">
    <div><Button icon={<History size={14} />} aria-expanded={open} disabled={busy || !state.groups.length}
      onClick={() => { clear(); setOpen(!open); }}>{open ? 'Close history preview' : 'Seed from group history'}</Button></div>
    {open && <Space direction="vertical" size="middle" className="full-width">
      <Typography.Text>Choose dates and enrolled or retired groups to review. Group selections are saved for this scope. The archive is reviewed locally, and only the examples you select contribute to the scope’s personality.</Typography.Text>
      <div><label htmlFor="personality-history-groups">Groups to review</label>
        <StringListInput id="personality-history-groups" mode="multiple" disabled={busy} value={groups} maxCount={PERSONALITY_HISTORY_GROUP_LIMIT} maxTagCount="responsive"
          options={state.groups.map(group => ({
            value: group.id, label: group.retired ? `${group.label} (Retired)` : group.label, reference: group.id
          }))}
          onChange={value => { clear(); void change('SAVE_HISTORY_GROUPS', { groupIds: value }); }} /></div>
      <Space wrap>
        <label>From (UTC)<Input type="date" value={from} max={through || today} disabled={busy}
          onChange={event => { clear(); setFrom(event.target.value); }} /></label>
        <label>Through (UTC)<Input type="date" value={through} min={from} max={today} disabled={busy}
          onChange={event => { clear(); setThrough(event.target.value); }} /></label>
      </Space>
      <div><Button icon={<Search size={14} />} loading={pending} disabled={busy || !valid} onClick={() => void inspect()}>Preview evidence</Button></div>
      {!valid && <Typography.Text type="secondary">Choose at least one group and a date range of up to one year ending today or earlier.</Typography.Text>}
      {error && <Alert type="error" showIcon message={error} />}
      {preview && <>
        <Typography.Text role="status">{preview.scanned} archive records reviewed on this page · {preview.examples.length} suggested examples.
          {preview.next.length > 0 && ' More records are available in this date range.'}</Typography.Text>
        {preview.examples.length ? <>
          <Typography.Text type="secondary">Select each example you endorse. For unverified replies, select it only if you recognize the assistant’s reply and the feedback applies to its style. Habits need support from multiple members on different days.</Typography.Text>
          <List dataSource={preview.examples} pagination={preview.examples.length > 8 ? { pageSize: 8, showSizeChanger: false } : false}
            renderItem={example => <List.Item><Space direction="vertical" size={2}>
              <Checkbox disabled={busy || example.alreadyCounted} checked={selected.includes(example.id)}
                onChange={event => setSelected(ids => event.target.checked ? [...ids, example.id] : ids.filter(id => id !== example.id))}>
                {example.direction === 'supports' ? 'Support' : 'Discourage'} · {example.label}
              </Checkbox>
              <Space wrap><Tag>{kindLabel[example.kind]}</Tag>{example.alreadyCounted && <Tag>Already counted</Tag>}
                <Typography.Text type="secondary">{example.group} · {example.date.slice(0, 10)}</Typography.Text></Space>
              {example.reply && <Typography.Text type="secondary">Reply · {example.reply}</Typography.Text>}
              <Typography.Text>Evidence · {example.feedback}</Typography.Text>
            </Space></List.Item>} />
          <div><Button type="primary" disabled={busy || !selected.length} onClick={() => void apply()}>
            {state.mode === 'OFF' ? 'Import and start review' : 'Import selected evidence'} ({selected.length})
          </Button></div>
        </> : <Typography.Text>No eligible feedback or explicit term definitions were found in this preview.</Typography.Text>}
        <Space wrap>
          {preview.next.length > 0 && <Button disabled={busy || !!selected.length} onClick={() => void inspect(preview.next)}>Review older records</Button>}
          {cursor && <Button disabled={busy || !!selected.length} onClick={() => void inspect()}>Back to newest records</Button>}
        </Space>
      </>}
    </Space>}
    {!!state.imports.length && <List header="History imports" dataSource={state.imports} renderItem={batch =>
      <List.Item><Space wrap><Typography.Text>{new Date(batch.date).toLocaleString()} · {batch.count} imported examples</Typography.Text>
        <Popconfirm title="Undo this history import?" description="Removes this batch’s remaining evidence and recalculates the scope’s habits. Feedback learned since the import is kept."
          disabled={busy} okText="Undo import" onConfirm={() => change('UNDO_IMPORT', { batchId: batch.id, confirm: true })}>
          <Button icon={<Undo2 size={14} />} disabled={busy}>Undo import</Button>
        </Popconfirm></Space></List.Item>} />}
  </Space>;
}

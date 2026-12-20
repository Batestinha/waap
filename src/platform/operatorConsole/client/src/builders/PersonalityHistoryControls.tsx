import { useState } from 'react';
import { Alert, Button, Checkbox, Input, RecordList, ConfirmAction, Space, Tag, BodyText, ListRow } from '#ui';
import { Undo2 } from "../components/ActionSymbols";
import { Search } from "#ui/icons";
import type { ConsolePersonalityState, PersonalityHistoryCursor, PersonalitySeedExample, PersonalitySeedPreview } from '../../../types';
import { api, errorMessage } from '../api/client';

const kindLabel: Record<PersonalitySeedExample['kind'], string> = {
  term: 'Group definition', feedback: 'Feedback on assistant reply', reaction: 'Reaction to assistant reply',
  unverified: 'Bot account reply · assistant authorship unverified'
};
type Props = {
  state: ConsolePersonalityState; endpoint: string; disabled: boolean;
  change: (mode: string, extra: Record<string, unknown>) => Promise<boolean>;
};
export function PersonalityHistoryControls({ state, endpoint, disabled, change }: Props) {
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
        profileId: state.scope.id, botIdentityId: state.bot.identityId, expected: state.expected, filter: { ...filter, cursor: page }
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
    <BodyText>Review past feedback or vocabulary definitions in the groups selected in Learning settings. Only selected examples are imported.</BodyText>
    <Space wrap>
      <label>From (UTC)<Input type="date" value={from} max={through || today} disabled={busy}
        onChange={event => { clear(); setFrom(event.target.value); }} /></label>
      <label>Through (UTC)<Input type="date" value={through} min={from} max={today} disabled={busy}
        onChange={event => { clear(); setThrough(event.target.value); }} /></label>
    </Space>
    <div><Button icon={<Search size={14} />} busy={pending} disabled={busy || !valid} onClick={() => void inspect()}>Preview examples</Button></div>
    {!valid && <BodyText type="secondary">Choose at least one group and a date range of up to one year ending today or earlier.</BodyText>}
    {error && <Alert tone="error" withIcon title={error} />}
    {preview && <>
      <BodyText role="status">{preview.scanned} archive records reviewed on this page · {preview.examples.length} suggested examples.
        {preview.next.length > 0 && ' More records are available in this date range.'}</BodyText>
      {preview.examples.length ? <>
        <BodyText type="secondary">Select each example you endorse. For unverified replies, select it only if you recognize the assistant’s reply and the feedback applies to its style. Habits need support from multiple members on different days.</BodyText>
        <RecordList records={preview.examples} pager={preview.examples.length > 8 ? { pageSize: 8 } : undefined}
          renderRow={example => <ListRow><Space direction="vertical" size={2}>
            <Checkbox disabled={busy || example.alreadyCounted} checked={selected.includes(example.id)}
              onChange={event => setSelected(ids => event.target.checked ? [...ids, example.id] : ids.filter(id => id !== example.id))}>
              {example.direction === 'supports' ? 'Support' : 'Discourage'} · {example.label}
            </Checkbox>
            <Space wrap><Tag>{kindLabel[example.kind]}</Tag>{example.alreadyCounted && <Tag>Already counted</Tag>}
              <BodyText type="secondary">{example.group} · {example.date.slice(0, 10)}</BodyText></Space>
            {example.reply && <BodyText type="secondary">Reply · {example.reply}</BodyText>}
            <BodyText>Evidence · {example.feedback}</BodyText>
          </Space></ListRow>} />
        <div><Button variant="primary" disabled={busy || !selected.length} onClick={() => void apply()}>
          {state.mode === 'OFF' ? 'Import and start review' : 'Import selected evidence'} ({selected.length})
        </Button></div>
      </> : <BodyText>No eligible feedback or explicit term definitions were found in this preview.</BodyText>}
      <Space wrap>
        {preview.next.length > 0 && <Button disabled={busy || !!selected.length} onClick={() => void inspect(preview.next)}>Review older records</Button>}
        {cursor && <Button disabled={busy || !!selected.length} onClick={() => void inspect()}>Back to newest records</Button>}
      </Space>
    </>}
    {!!state.imports.length && <RecordList header="History imports" records={state.imports} renderRow={batch =>
      <ListRow><Space wrap><BodyText>{new Date(batch.date).toLocaleString()} · {batch.count} imported examples</BodyText>
        <ConfirmAction confirm={{ label: "Undo import", onPress: () => change('UNDO_IMPORT', { batchId: batch.id, confirm: true }) }} title="Undo this history import?" detail="Remove the remaining evidence from this import and recalculate habits for this Bot Profile. Feedback learned since the import is kept."
          disabled={busy}>
          <Button icon={<Undo2 size={14} />} disabled={busy}>Undo import</Button>
        </ConfirmAction></Space></ListRow>} />}
  </Space>;
}

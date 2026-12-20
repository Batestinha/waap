import { useState } from 'react';
import { Alert, Button, Checkbox, Input, useFeedback } from '#ui';
import type { BusinessLabel, InboxChat, InboxOrganization } from '../../../../crewInboxContract';
import { errorMessage } from '../../api/client';
import { postChatAction, requireCompleted, type ActionTarget } from './conversationActions';
import { formLabel as t } from './InlineFormEditor';

const palette = [
  '#ff9485', '#64c4ff', '#ffd429', '#dfaef0', '#99b6c1', '#55ccb3', '#ff9dff', '#d3a91d',
  '#6d7cff', '#d7e752', '#00d0e2', '#ffc5c7', '#93ceac', '#f74848', '#00a0f2', '#83e3d5',
  '#ffb8b2', '#c1e6ac', '#c2a7f0', '#ffe2ae'
];

export function assignedBusinessLabels(chat: InboxChat, binding: string, organization?: InboxOrganization) {
  const ids = chat.businessLabelIds?.[binding] ?? [];
  return organization?.businessLabels?.[binding]?.filter(label => ids.includes(label.id)) ?? [];
}

export function BusinessLabelChips({ labels }: { labels: BusinessLabel[] }) {
  if (!labels.length) return null;
  return <span className="business-label-chips" data-ui="business-labels">
    {labels.map(label => <span className="business-label-chip" key={label.id} title={label.name}>
      <span className="business-label-color" style={label.color === null ? undefined : { backgroundColor: palette[label.color] }} aria-hidden />
      {label.name}
    </span>)}
  </span>;
}

export function BusinessLabelPicker(props: {
  labels: BusinessLabel[]; assigned: string[]; target: ActionTarget; close: () => void; changed: () => void
}) {
  const { toast } = useFeedback();
  const [picked, setPicked] = useState(() => new Set(props.assigned));
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const visible = props.labels.filter(label => [label.name, label.id].some(value => value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())));
  const changed = props.assigned.length !== picked.size || props.assigned.some(id => !picked.has(id));

  async function save() {
    setBusy(true);
    setError('');
    try {
      requireCompleted(await postChatAction(props.target, { kind: 'labels', labelIds: [...picked] }));
      props.changed();
      void toast.success(t('Labels updated.', 'Etiquetas atualizadas.'));
      props.close();
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  return <div className="business-label-picker">
    {props.labels.length > 6 && <Input aria-label={t('Find a label', 'Procurar uma etiqueta')} value={query} onChange={event => setQuery(event.target.value)} />}
    {!visible.length && <span>{t('No labels found', 'Nenhuma etiqueta encontrada')}</span>}
    <div className="message-action-list">
      {visible.map(label => <Checkbox key={label.id} checked={picked.has(label.id)} disabled={busy}
        onChange={event => {
          const next = new Set(picked);
          if (event.target.checked) next.add(label.id); else next.delete(label.id);
          setPicked(next);
        }}><BusinessLabelChips labels={[label]} /></Checkbox>)}
    </div>
    {error && <Alert tone="error" title={error} />}
    <Button variant="primary" busy={busy} disabled={!changed} onClick={() => void save()}>{t('Save labels', 'Guardar etiquetas')}</Button>
  </div>;
}

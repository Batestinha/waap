import { useEffect, useState } from 'react';
import { Alert, Button, DrawerPanel, ComboBox, Space, LoadingIndicator } from '#ui';
import { Eye } from '../components/ActionSymbols';
import type { ConsolePersonalityPractice, ConsolePersonalityState, PersonalityEvidenceEntry, PersonalityEvidencePage } from '../../../types';
import { api, errorMessage, withQueryParams } from '../api/client';

const kinds: Record<PersonalityEvidenceEntry['kind'], string> = {
  message: 'Group message', sticker_reply: 'Sticker sent as a reply', sticker: 'Standalone sticker',
  reaction: 'Reaction to a reply', record: 'Source message unavailable'
};
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
interface EvidenceProps { endpoint: string; habit: ConsolePersonalityPractice; profileId: string; groups: ConsolePersonalityState['groups'] }

function EvidenceList({ url, renderActions }: { url: string; renderActions: (page: PersonalityEvidencePage) => React.ReactNode }) {
  const [page, setPage] = useState<PersonalityEvidencePage>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api<PersonalityEvidencePage>(url, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setPage(data);
    }).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [url, retry]);

  if (error) return <Alert tone="error" withIcon title={error} action={<Button size="small" onClick={() => setRetry(n => n + 1)}>Retry</Button>} />;
  if (!page) return <div role="status"><LoadingIndicator size="small" /> Loading evidence…</div>;
  return <>
    {page.entries.length ? <ul className="personality-evidence-list">
      {page.entries.map((entry, index) => <li key={index}>
        <div className="personality-evidence-meta"><time dateTime={entry.date}>{dateFormat.format(new Date(entry.date))}</time>
          {entry.group && <span> · {entry.group}</span>}{entry.provenance === 'semantic' && <span> · Semantic classification</span>}{entry.direction === 'discourages' && <strong> · Contrary feedback</strong>}</div>
        {entry.operatorTaught && <span>The operator marked this account’s own joke.</span>}
        {entry.sharedLaughter && <span>At least two different members laughed directly at this remark.</span>}
        {entry.setupExcerpt && <><span>Earlier in the exchange</span><blockquote>{entry.setupExcerpt}</blockquote></>}
        {entry.relatedExcerpt && <><span>Message being answered</span><blockquote>{entry.relatedExcerpt}</blockquote></>}
        {entry.relatedExcerpt ? <span>{entry.kind === 'reaction' ? 'Reaction' : 'Reply'}</span>
          : entry.kind !== 'message' && <span>{kinds[entry.kind]}</span>}
        {entry.excerpt && <blockquote>{entry.excerpt}</blockquote>}
      </li>)}
    </ul> : <p>No retained observations match this view.</p>}
    {renderActions(page)}
  </>;
}

function AllEvidence({ endpoint, habit, profileId, groups }: EvidenceProps) {
  const [cursors, setCursors] = useState<string[]>([]);
  const [groupId, setGroupId] = useState<string>();
  const url = withQueryParams(endpoint, { practice: habit.key, profileId, view: 'all', after: cursors.at(-1), groupId });
  return <div className="personality-evidence-all">
    {(habit.key.startsWith('conversation|') || habit.key.startsWith('expression|')) && <p>
      One matching message represents a member’s contribution to this habit on a given UTC day. The learner keeps each member’s four most recent days for the habit.
    </p>}
    {habit.kind === 'humour' && <p>The score counts each member’s four most recent days of evidence for this habit. You can inspect the original exchange when it is available.</p>}
    <ComboBox aria-label="Filter evidence by group" clearable searchable searchField="label" placeholder="All source groups"
      className="full-width" value={groupId} onChange={id => { setCursors([]); setGroupId(id); }}
      options={groups.map(group => ({ value: group.id, label: group.label + (group.retired ? ' (Retired)' : '') }))}
      filter={(query, option) => [option?.label, option?.value].some(text => text?.toLowerCase().includes(query.toLowerCase()))} />
    <EvidenceList key={url} url={url} renderActions={page => <Space wrap>
      <span>{page.total.toLocaleString()} retained {page.total === 1 ? 'observation' : 'observations'}</span>
      {(cursors.length > 0 || page.next) && <>
        <Button disabled={!cursors.length} onClick={() => setCursors(stack => stack.slice(0, -1))}>Previous</Button>
        <span>Page {cursors.length + 1}</span>
        <Button disabled={!page.next} onClick={() => page.next && setCursors(stack => [...stack, page.next!])}>Next</Button>
      </>}
    </Space>} />
  </div>;
}

export function PersonalityHabitEvidence(props: EvidenceProps) {
  const [open, setOpen] = useState(false);
  const url = withQueryParams(props.endpoint, { practice: props.habit.key, profileId: props.profileId, view: 'preview' });
  return <section className="personality-evidence" aria-label="Evidence examples">
    <strong>Evidence examples</strong>
    <EvidenceList key={url} url={url} renderActions={page => page.total > 0 &&
      <Button size="small" icon={<Eye size={14} />} onClick={() => setOpen(true)}>View all evidence ({page.total.toLocaleString()})</Button>} />
    <DrawerPanel title={props.habit.label + ' · All evidence'} open={open} onDismiss={() => setOpen(false)} width="min(100vw, 560px)">
      {open && <AllEvidence {...props} />}
    </DrawerPanel>
  </section>;
}

import { PageViewSelector } from '../../components/PageViewSelector';
import { PageSearch } from '../../components/PageSearch';
import { departureImpact, rosterIds } from '../../components/reviewState';
import { useRef, useState } from 'react';
import { Alert, App, Button, Empty, Form, Input, Modal, Select, Space, Spin } from '@m3/ui';
import { Link, useSearchParams } from 'react-router-dom';
import { Users } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useDirectoryRead, useOptionalPageData } from '../../app/hooks';
import { ApiError, errorMessage, withQueryParams } from '../../api/client';
import { AccountAvatar } from '../../components/AccountAvatar';
import { EntityRow, RowIcon, Section } from '../../components/modern';
import { ScopeTransferPage } from '../groups/ScopeTransferPage';
import { CrewCoverage, type CoverageGap } from '../crew/CrewCoverage';
import { CrewChatsPage } from '../crew/CrewChatsPage';
import { pagePath, runAction } from '../crew/crewModel';

type Binding = { id: string; displayName: string | null; desiredRunning?: boolean; linked?: boolean;
  account?: { displayName: string | null; phoneNumber: string | null } | null };
type Crew = { id: string; employerBindingId: string; employer: Binding | null;
  workers: Array<{ bindingId: string; binding: Binding | null; readiness: { groups: { gaps: CoverageGap[] } } }> };
type Overview = { crews: Crew[]; available: Binding[] };
type Profile = { id: string; name: string; kind: string };

const nameOf = (binding: Binding) => binding.account?.displayName ?? binding.displayName ?? binding.id;
const members = (crew: Crew) => [crew.employer, ...crew.workers.map(row => row.binding)].filter((row): row is Binding => Boolean(row));
const needsAttention = (binding: Binding) => !binding.desiredRunning ? 'Stopped' : !binding.linked ? 'Link required' : null;

export function CrewsPage(props: RoutedPageProps) {
  const [params] = useSearchParams();
  if (params.get('tab') === 'move') return <ScopeTransferPage key={props.runtimeContext.selectedRuntimeBindingId} {...props}/>;
  return <CrewRoster {...props}/>;
}

function CrewRoster(props: RoutedPageProps) {
  const { message } = App.useApp();
  const [params, setParams] = useSearchParams();
  const { data: overview, error, reload: load } = useDirectoryRead<Overview>('crew.overview', {}, props.refreshKey, props.onAuthLost);
  const [removal, setRemoval] = useState<{ crew: Crew; binding: Binding } | null>(null);
  const [adding, setAdding] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const profiles = useOptionalPageData<Profile[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const change = async (id: string, body: Record<string, unknown>) => {
    setBusy(true);
    try { await runAction(id, body); setAdding(''); load(); await props.runtimeContext.reload(); }
    catch (failure) { message.error(errorMessage(failure)); }
    finally { setBusy(false); }
  };
  if (error) return <Alert type="error" message={error} action={<Button onClick={() => void load()}>Retry</Button>} />;
  if (!overview) return <Spin />;
  const select = (crewId?: string) => { setAdding(''); setParams(crewId ? { crewId } : {}); };
  const crewId = params.get('crewId');
  const crew = overview.crews.find(row => row.id === crewId);
  const solo = overview.available.find(row => row.id === crewId);
  const options = overview.available.map(binding => ({ value: binding.id, label: nameOf(binding) }));
  const picker = <Select<string> {...(adding ? { value: adding } : {})} aria-label="Available bot" placeholder="Choose a bot" options={options}
    showSearch optionFilterProp="label" onChange={setAdding} style={{ minWidth: 180 }} />;
  const remove = (binding: Binding) => { if (crew) setRemoval({ crew, binding }); };
  const profilesPath = pagePath(props, 'scopes', '/settings/bot-profiles');
  if (crew || solo) {
    const roster = crew ? members(crew) : [solo!];
    const bindingId = roster[0]?.id;
    const panels = [
          { value: 'members', label: 'Members', children: <Section title={crew ? roster.map(nameOf).sort().join(' + ') : nameOf(solo!)} flush>
            <div className="m-list roster-identities">{roster.map(binding => <EntityRow key={binding.id} title={nameOf(binding)}
              leading={<AccountAvatar name={nameOf(binding)} size={36} />}
              subtitle={[
                crew ? binding.id === crew.employerBindingId ? 'Employer' : 'Worker' : 'Solo bot',
                needsAttention(binding)
              ].filter(Boolean).join(' · ')}
              tone={needsAttention(binding) ? 'warning' : undefined}
              to={withQueryParams(pagePath(props, 'whatsapp-accounts-providers', '/platform/accounts'), { runtimeBindingId: binding.id, tab: 'linked' })}
              trailing={crew ? <Button danger type="text" aria-label={`Remove ${nameOf(binding)}`} onClick={() => remove(binding)}>Remove</Button> : undefined} />)}</div>
            {crew && options.length ? <Space wrap>{picker}<Button loading={busy} disabled={!adding}
              onClick={() => void change('crew.worker.add', { crewId, workerBindingId: adding })}>Add member</Button></Space> : null}
            {solo ? <Button loading={busy} onClick={() => void change('crew.create', { employerBindingId: solo.id }).then(() => select())}>Create crew with this bot</Button> : null}
          </Section> },
          { value: 'coverage', label: 'Coverage', children: <CrewCoverage crewId={crewId!} refreshKey={props.refreshKey}
            gaps={Object.fromEntries((crew?.workers ?? []).map(member => [member.bindingId, member.readiness.groups.gaps]))}
            onOpen={chatId => setParams({ crewId: crewId!, tab: 'chats', chatId })} /> },
          // USER 12-11: Chats only shows who serves a chat; the editors live here. Each bot's profile, "Doesn't act",
          // test or production and language per chat; a person's private profiles, language and access.
          ...(bindingId ? [
            { value: 'chats', label: 'Chats', children: <CrewChatsPage {...props} crewBindingId={bindingId} peopleOnly={false} /> },
            { value: 'people', label: 'People', children: <CrewChatsPage {...props} crewBindingId={bindingId} peopleOnly /> }
          ] : [])
    ];
    const active = panels.find(item => item.value === params.get('tab')) ?? panels[0];
    return <Space direction="vertical" className="full-width">
      {removal && removal.crew.id === crewId && <RemoveMember {...removal}
        onCancel={() => setRemoval(null)}
        onRemoved={() => { setRemoval(null); load(); void props.runtimeContext.reload(); }} />}
      {active && <PageViewSelector label="Crew view" value={active.value}
        onChange={tab => setParams({ crewId: crewId!, tab })} options={panels} />}
      {active?.children}
    </Space>;
  }
  const rows = (profiles.data ?? []).filter(row => row.kind !== 'GLOBAL' && row.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return <div className="bot-roster-workspace">
    <div className="m-sections">
      {overview.crews.length ? <Section title="Crews" flush><div className="m-list roster-identities">
        {overview.crews.map(row => <EntityRow key={row.id} leading={<RowIcon><Users size={18} aria-hidden="true" /></RowIcon>}
          title={members(row).map(nameOf).sort().join(' + ')}
          subtitle={row.employer ? `Led by ${nameOf(row.employer)}` : undefined} onClick={() => select(row.id)} />)}
      </div></Section> : null}
      {overview.available.length ? <Section title="Solo bots" flush><div className="m-list roster-identities">
        {overview.available.map(binding => <EntityRow key={binding.id} title={nameOf(binding)}
          leading={<AccountAvatar name={nameOf(binding)} size={36} />}
          subtitle={needsAttention(binding) ?? undefined}
          tone={needsAttention(binding) ? 'warning' : undefined} onClick={() => select(binding.id)} />)}
      </div></Section> : null}
      {!overview.crews.length && !overview.available.length ? <Empty description="Connect an account to add a bot." /> : null}
    </div>
    <Section title="Bot Profiles" flush actions={<Link to={profilesPath}>Manage profiles</Link>}>
      <PageSearch query={search} onQuery={setSearch} label="Find a Bot Profile" />
      {rows.length ? <div className="m-list roster-identities">
        {rows.map(profile => <EntityRow key={profile.id} title={profile.name}
          to={withQueryParams(profilesPath, { scopeId: profile.id, runtimeBindingId })} />)}
      </div> : null}
      {profiles.error ? <Alert type="error" message={profiles.error} /> : profiles.data && !rows.length ? <Empty description="No matching profiles" /> : null}
    </Section>
  </div>;
}

function RemoveMember(props: { crew: Crew; binding: Binding; onCancel: () => void; onRemoved: () => void }) {
  const [crew, setCrew] = useState(props.crew);
  const [form] = Form.useForm<{ reason: string }>();
  const input = useRef<React.ComponentRef<typeof Input.TextArea>>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { id } = props.binding;
  const impact = departureImpact(crew, id, key => {
    const current = members(crew).find(row => row.id === key);
    return current ? nameOf(current) : key;
  });
  async function submit({ reason }: { reason: string }) {
    if (busy || !impact) return;
    setBusy(true);
    try {
      const current = (await runAction<Overview>('crew.overview', {})).crews.find(row => row.id === crew.id);
      if (!current) { setError('This crew no longer exists. Close this dialog and refresh the roster.'); return; }
      if (JSON.stringify(rosterIds(current)) !== JSON.stringify(rosterIds(crew))) {
        setCrew(current); setError('The roster changed. Review the new outcome before continuing.'); return;
      }
      await runAction('crew.worker.remove', { crewId: crew.id, workerBindingId: id, expectedRoster: rosterIds(crew), reason: reason.trim(), confirm: true });
      props.onRemoved();
    } catch (failure) {
      setError(errorMessage(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        try {
          const updated = (await runAction<Overview>('crew.overview', {})).crews.find(row => row.id === crew.id);
          if (updated) setCrew(updated);
          else setError('This crew no longer exists. Close this dialog and refresh the roster.');
        } catch (readError) { setError(errorMessage(readError)); }
      }
    } finally { setBusy(false); }
  }
  return <Modal open title={`Remove ${nameOf(props.binding)} from this crew?`}
    okText={impact?.action ?? 'Remove'} okButtonProps={{ danger: true, disabled: !impact }}
    confirmLoading={busy} onOk={form.submit} onCancel={() => { if (!busy) props.onCancel(); }}>
    <p>{impact?.detail ?? 'This bot has already left the crew.'}</p>
    {error && <Alert type="warning" message={error} showIcon />}
    <Form form={form} layout="vertical" disabled={busy} onFinish={submit} onFinishFailed={() => input.current?.focus()}>
      <Form.Item name="reason" label="Reason" rules={[{ required: true, whitespace: true, message: 'Enter a reason.' }]}>
        <Input.TextArea ref={input} autoSize={{ minRows: 2, maxRows: 6 }} />
      </Form.Item>
    </Form>
  </Modal>;
}

import { useState } from 'react';
import { Alert, App, Button, Empty, Input, Select, Space, Spin, Tabs } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Users } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useDirectoryRead, useOptionalPageData } from '../../app/hooks';
import { errorMessage, withQueryParams } from '../../api/client';
import { EntityRow, RowIcon, Section, StatusLabel } from '../../components/modern';
import { ScopeTransferPage } from '../groups/ScopeTransferPage';
import { CrewCoverage, type CoverageGap } from '../crew/CrewCoverage';
import { CrewChatsPage } from '../crew/CrewChatsPage';
import { pagePath, runAction } from '../crew/crewModel';

type Binding = { id: string; displayName: string | null; desiredRunning?: boolean; linked?: boolean;
  account?: { displayName: string | null; phoneNumber: string | null } | null };
type Crew = { id: string; employerBindingId: string; employer: Binding | null;
  workers: Array<{ bindingId: string; binding: Binding | null; readiness: { groups: { gaps: CoverageGap[] } } }> };
type Overview = { crews: Crew[]; available: Binding[] };
type Profile = { id: string; name: string; kind: string; groupCount: number; pluginCount: number };

const nameOf = (binding: Binding) => binding.account?.displayName ?? binding.displayName ?? binding.id;
const members = (crew: Crew) => [crew.employer, ...crew.workers.map(row => row.binding)].filter((row): row is Binding => Boolean(row));

export function CrewsPage(props: RoutedPageProps) {
  const [params] = useSearchParams();
  if (params.get('tab') === 'move') return <ScopeTransferPage key={props.runtimeContext.selectedRuntimeBindingId} {...props}/>;
  return <CrewRoster {...props}/>;
}

function CrewRoster(props: RoutedPageProps) {
  const { message, modal } = App.useApp();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { data: overview, error, reload: load } = useDirectoryRead<Overview>('crew.overview', {}, props.refreshKey, props.onAuthLost);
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
  const remove = (binding: Binding) => {
    let reason = '';
    modal.confirm({ title: `Remove ${nameOf(binding)} from this crew?`, okText: 'Remove', okButtonProps: { danger: true },
      content: <Input.TextArea aria-label="Reason" placeholder="Reason" onChange={event => { reason = event.target.value; }} />,
      onOk: async () => {
        if (!reason.trim()) throw new Error('Enter a reason.');
        await change('crew.worker.remove', { crewId, workerBindingId: binding.id, reason: reason.trim(), confirm: true });
      } });
  };
  const profilesPath = pagePath(props, 'scopes', '/settings/bot-profiles');
  if (crew || solo) {
    const roster = crew ? members(crew) : [solo!];
    const bindingId = roster[0]?.id;
    return <Space direction="vertical" className="full-width"><Button onClick={() => select()}>Back to bots</Button>
      <Tabs activeKey={['coverage', 'chats', 'people'].includes(params.get('tab') ?? '') ? params.get('tab')! : 'members'}
        onChange={tab => setParams({ crewId: crewId!, tab })} destroyInactiveTabPane items={[
          { key: 'members', label: 'Members', children: <Section title={crew ? roster.map(nameOf).sort().join(' + ') : nameOf(solo!)}>
            {roster.map(binding => <EntityRow key={binding.id} title={nameOf(binding)} subtitle={binding.account?.phoneNumber}
              meta={<StatusLabel tone={binding.desiredRunning && binding.linked ? 'ok' : 'warning'}>{binding.desiredRunning ? binding.linked ? 'Available' : 'Link required' : 'Stopped'}</StatusLabel>}
              onClick={() => navigate(withQueryParams(pagePath(props, 'whatsapp-accounts-providers', '/platform/accounts'), { runtimeBindingId: binding.id, tab: 'linked' }))}
              trailing={crew ? <Button danger type="text" onClick={() => remove(binding)}>Remove</Button> : undefined} />)}
            {crew && options.length ? <Space wrap>{picker}<Button loading={busy} disabled={!adding}
              onClick={() => void change('crew.worker.add', { crewId, workerBindingId: adding })}>Add member</Button></Space> : null}
            {solo ? <Button loading={busy} onClick={() => void change('crew.create', { employerBindingId: solo.id }).then(() => select())}>Create crew with this bot</Button> : null}
          </Section> },
          { key: 'coverage', label: 'Coverage', children: <CrewCoverage crewId={crewId!} refreshKey={props.refreshKey}
            gaps={Object.fromEntries((crew?.workers ?? []).map(member => [member.bindingId, member.readiness.groups.gaps]))}
            onOpen={chatId => setParams({ crewId: crewId!, tab: 'chats', chatId })} /> },
          // USER 12-11: Chats only shows who serves a chat; the editors live here. Each bot's profile, "Doesn't act",
          // test or production and language per chat; a person's private profiles, language and access.
          ...(bindingId ? [
            { key: 'chats', label: 'Chats', children: <CrewChatsPage {...props} crewBindingId={bindingId} peopleOnly={false} /> },
            { key: 'people', label: 'People', children: <CrewChatsPage {...props} crewBindingId={bindingId} peopleOnly /> }
          ] : [])
        ]} /></Space>;
  }
  const rows = (profiles.data ?? []).filter(row => row.kind !== 'GLOBAL' && row.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return <div className="bot-roster-workspace">
    <Section title="Crews and solo bots">{overview.crews.map(row => <EntityRow key={row.id} leading={<RowIcon><Users size={18}/></RowIcon>}
      title={members(row).map(nameOf).sort().join(' + ')} subtitle={`${members(row).length} members`} onClick={() => select(row.id)} />)}
      {overview.available.map(binding => <EntityRow key={binding.id} title={nameOf(binding)} subtitle="Solo bot" onClick={() => select(binding.id)} />)}
      {!overview.crews.length && !overview.available.length ? <Empty description="Connect an account to add a bot." /> : null}
    </Section>
    <Section title="Bot Profiles" actions={<Button type="link" onClick={() => navigate(profilesPath)}>Manage profiles</Button>}>
      <Input.Search allowClear aria-label="Find a Bot Profile" placeholder="Find a Bot Profile" value={search} onChange={event => setSearch(event.target.value)} />
      {rows.map(profile => <EntityRow key={profile.id} title={profile.name} subtitle={`${profile.pluginCount} plugins`}
        onClick={() => navigate(withQueryParams(profilesPath, { scopeId: profile.id, runtimeBindingId }))} />)}
      {profiles.error ? <Alert type="error" message={profiles.error} /> : profiles.data && !rows.length ? <Empty description="No matching profiles" /> : null}
    </Section>
  </div>;
}

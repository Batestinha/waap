import { BotDetails, availability } from './BotDirectoryPage';
import { CrewRuleEditor, option, postBot, surfaceNames, useBotLibrary, type JoinPreview } from './CrewRuleEditor';
import { PageViewSelector } from '../../components/PageViewSelector';
import { PageSearch } from '../../components/PageSearch';
import { departureImpact, rosterIds } from '../../components/reviewState';
import { useRef, useState } from 'react';
import { Alert, App, Button, Empty, Form, Input, Modal, Popconfirm, Select, Space, Spin } from '@m3/ui';
import { Link, useSearchParams } from 'react-router-dom';
import { Pencil, Plus, Users } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useDirectoryRead } from '../../app/hooks';
import { ApiError, errorMessage, withQueryParams } from '../../api/client';
import { AccountAvatar } from '../../components/AccountAvatar';
import { EntityRow, RowIcon, Section } from '../../components/modern';
import { ScopeTransferPage } from '../groups/ScopeTransferPage';
import { CrewCoverage, type CoverageGap } from '../crew/CrewCoverage';
import { CrewChatsPage } from '../crew/CrewChatsPage';
import { pagePath, runAction } from '../crew/crewModel';

type Binding = { id: string; displayName: string | null; desiredRunning?: boolean; linked?: boolean;
  account?: { bot?: { id: string; name: string } | null; displayName: string | null; phoneNumber: string | null } | null };
type Crew = { id: string; name?: string; employerBindingId: string; employer: Binding | null;
  workers: Array<{ bindingId: string; binding: Binding | null; readiness: { groups: { gaps: CoverageGap[] } } }> };
type Overview = { crews: Crew[]; available: Binding[] };

const nameOf = (binding: Binding) => binding.account?.bot?.name ?? binding.account?.displayName ?? binding.displayName ?? binding.id;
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
  const directory = useBotLibrary(props.refreshKey);
  const [join, setJoin] = useState<JoinPreview>();
  const [draft, setDraft] = useState('');
  const [accountId, setAccount] = useState('');
  const [crewName, setCrewName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [create, setCreate] = useState<'bot' | 'crew'>();
  const reload = () => { directory.reload(); load(); void props.runtimeContext.reload(); };
  const change = async (id: string, body: Record<string, unknown>) => {
    setBusy(true);
    try { await runAction(id, body); setAdding(''); setJoin(undefined); setCreate(undefined); setRenaming(false); reload(); }
    catch (failure) { message.error(errorMessage(failure)); }
    finally { setBusy(false); }
  };
  if (error) return <Alert type="error" message={error} action={<Button onClick={() => void load()}>Retry</Button>} />;
  if (directory.error) return <Alert type="error" message={directory.error} action={<Button onClick={directory.reload}>Retry</Button>} />;
  if (!overview || !directory.data) return <Spin />;
  const data = directory.data;
  const accountsPath = pagePath(props, 'whatsapp-accounts-providers', '/platform/accounts');
  const accountFor = (bot: DirectoryBot) => data.accounts.find(a => a.id === bot.whatsAppAccountId);
  type DirectoryBot = typeof data.bots[number];
  const botFor = (binding: Binding) => data.bots.find(b => b.id === binding.account?.bot?.id || accountFor(b)?.bindingId === binding.id);
  const select = (crewId?: string) => { setAdding(''); setJoin(undefined); setRenaming(false); setParams(crewId ? { crewId } : {}); };
  const crewId = params.get('crewId');
  const crew = overview.crews.find(row => row.id === crewId);
  const solo = overview.available.find(row => row.id === crewId);
  const bot = data.bots.find(b => b.id === params.get('botId') ||
    (!crewId && !params.has('botId') && accountFor(b)?.bindingId && accountFor(b)?.bindingId === params.get('runtimeBindingId')));
  const options = overview.available.filter(botFor).map(binding => ({ value: binding.id, label: nameOf(binding) }));
  const picker = <Select<string> {...(adding ? { value: adding } : {})} aria-label="Available bot" placeholder="Choose a bot" options={options}
    disabled={busy} showSearch optionFilterProp="label" onChange={id => { setAdding(id); setJoin(undefined); }} style={{ minWidth: 180 }} />;
  const previewJoin = async () => {
    setBusy(true);
    try { setJoin(await postBot<JoinPreview>({ action: 'joinPreview', bindingId: adding, crewId })); }
    catch (e) { message.error(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const createBot = async () => {
    setBusy(true);
    try {
      const result = await postBot<{ id: string }>({ action: 'create', name: draft, accountId });
      setDraft(''); setAccount(''); setCreate(undefined); reload(); setParams({ botId: result.id });
    } catch (e) { message.error(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const remove = (binding: Binding) => { if (crew) setRemoval({ crew, binding }); };
  const profilesPath = pagePath(props, 'scopes', '/settings/bot-profiles');
  if (bot) {
    const bindingId = accountFor(bot)?.bindingId;
    const membership = overview.crews.find(row => members(row).some(b => b.id === bindingId));
    const tab = params.get('tab') ?? 'overview';
    return <Space direction="vertical" className="full-width">
      <Space wrap><Button onClick={() => select()}>Roster</Button>
        {membership && <Button onClick={() => select(membership.id)}>Manage crew</Button>}</Space>
      {bindingId && <PageViewSelector label="Bot view" value={tab} options={[
        { value: 'overview', label: bot.name }, { value: 'chats', label: 'Chats' }, { value: 'people', label: 'People' }
      ]} onChange={next => setParams({ botId: bot.id, tab: next })} />}
      {bindingId && (tab === 'chats' || tab === 'people')
        ? <CrewChatsPage {...props} crewBindingId={bindingId} peopleOnly={tab === 'people'} />
        : <BotDetails key={bot.id} bot={bot} data={data} profilesPath={profilesPath} accountPath={accountsPath} onChanged={reload} />}
    </Space>;
  }
  if (crew || solo) {
    const roster = crew ? members(crew) : [solo!];
    const bindingId = roster[0]?.id;
    const panels = [
          { value: 'members', label: 'Members', children: <Section title={crew ? crew.name ?? roster.map(nameOf).sort().join(' + ') : nameOf(solo!)}
            actions={crew && <Button icon={<Pencil size={15} />} onClick={() => {
              setCrewName(crew.name ?? ''); setRenaming(true);
            }}>Rename crew</Button>} flush>
            <div className="m-list roster-identities">{roster.map(binding => <EntityRow key={binding.id} title={nameOf(binding)}
              leading={<AccountAvatar name={nameOf(binding)} size={36} />}
              subtitle={[
                crew ? binding.id === crew.employerBindingId ? 'Employer' : 'Worker' : 'Solo bot',
                needsAttention(binding)
              ].filter(Boolean).join(' · ')}
              tone={needsAttention(binding) ? 'warning' : undefined}
              onClick={() => { const selected = botFor(binding); if (selected) setParams({ botId: selected.id }); }}
              trailing={crew ? <Button danger type="text" aria-label={`Remove ${nameOf(binding)}`} onClick={() => remove(binding)}>Remove</Button> : undefined} />)}</div>
            {crew && options.length ? <Space wrap>{picker}<Button loading={busy} disabled={!adding}
              onClick={previewJoin}>Review membership</Button></Space> : null}
            {crew && join && <Section title="Joining this crew" description="Individual choices and exclusions stay in place.">
              {join.impact.map((row, i) => <div key={i}>
                {row.label || row.targetId || surfaceNames[row.surface as keyof typeof surfaceNames]} · {row.status} · {join.rules[i]?.profileIds.map(id => data.profiles.find(p => p.id === id)?.name).join(', ')}
              </div>)}
              <Button loading={busy} onClick={() => void change('crew.worker.add', { crewId, workerBindingId: adding, expected: join.revision })}>Add member</Button>
            </Section>}
            {crew && crew.workers.map(w => w.binding && <Popconfirm key={w.bindingId}
              title={'Make ' + nameOf(w.binding) + ' the employer?'}
              onConfirm={() => change('crew.employer.swap', { crewId, workerBindingId: w.bindingId, reason: 'Operator handover from roster', confirm: true })}>
              <Button disabled={busy}>Hand over to {nameOf(w.binding)}</Button>
            </Popconfirm>)}
            {solo ? <Button loading={busy} onClick={() => void change('crew.create', { employerBindingId: solo.id }).then(() => select())}>Create crew with this bot</Button> : null}
          </Section> },
          ...(crew ? [{ value: 'assignments', label: 'Assignments', children: <div className="m-sections">
            {(Object.keys(surfaceNames) as (keyof typeof surfaceNames)[]).map(surface =>
              <CrewRuleEditor key={surface} data={data} crewId={crew.id} surface={surface} onChange={reload} />)}
          </div> }] : []),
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
      <Button onClick={() => select()}>Roster</Button>
      {crew && renaming && <Modal open title="Rename crew" okText="Save name" confirmLoading={busy}
        okButtonProps={{ disabled: !crewName.trim() }} onCancel={() => setRenaming(false)}
        onOk={() => change('crew.rename', { crewId: crew.id, name: crewName.trim() })}>
        <Input aria-label="Crew name" maxLength={100} value={crewName} onChange={event => setCrewName(event.target.value)} />
      </Modal>}
      {removal && removal.crew.id === crewId && <RemoveMember {...removal}
        hasRules={data.rules.some(r => r.crewId === crewId)}
        onCancel={() => setRemoval(null)}
        onRemoved={() => { setRemoval(null); reload(); }} />}
      {active && <PageViewSelector label="Crew view" value={active.value}
        onChange={tab => setParams({ crewId: crewId!, tab })} options={panels} />}
      {active?.children}
    </Space>;
  }
  const needle = search.toLocaleLowerCase().trim();
  const matches = (bot: DirectoryBot) => [bot.name, bot.id, bot.whatsAppAccountId, accountFor(bot)?.name, accountFor(bot)?.bindingId]
    .some(field => field?.toLocaleLowerCase().includes(needle));
  const rosterRow = (bot: DirectoryBot) => {
    const account = accountFor(bot);
    return <EntityRow key={bot.id} title={bot.name} leading={<AccountAvatar name={bot.name} src={bot.avatar} size={38} />}
      subtitle={[availability(account), account?.name !== bot.name ? account?.name : '',
        account?.chats ? account.chats + (account.chats === 1 ? ' group' : ' groups') : '',
        account?.privateAssignments ? account.privateAssignments + ' private assignments' : '', bot.routes.length ? bot.routes.map(r =>
        surfaceNames[r.surface as keyof typeof surfaceNames]).join(', ') : ''].filter(Boolean).join(' · ')}
      onClick={() => setParams({ botId: bot.id })} />;
  };
  const grouped = new Set(overview.crews.flatMap(crew => members(crew).map(b => botFor(b)?.id)));
  const independent = data.bots.filter(bot => !grouped.has(bot.id) && matches(bot));
  const matchesCrew = (crew: Crew) => Boolean(crew.name?.toLocaleLowerCase().includes(needle));
  return <div className="m-page">
    <Space wrap>
      <Button type="primary" icon={<Plus size={16} />} onClick={() => setCreate('bot')}>Create bot</Button>
      <Button icon={<Plus size={16} />} disabled={!options.length} onClick={() => { setAdding(''); setCrewName(''); setCreate('crew'); }}>Create crew</Button>
      <Link to={profilesPath}>Profiles</Link>
    </Space>
    <PageSearch query={search} onQuery={setSearch} label="Find a crew, bot or account" />
    {data.pendingVoices > 0 && <Alert type="info" message={data.pendingVoices + ' legacy voices await migration review.'} />}
    {create && <Modal open onCancel={() => setCreate(undefined)} title={create === 'bot' ? 'Create bot' : 'Create crew'}
      okText="Create" confirmLoading={busy} okButtonProps={{ disabled: create === 'bot' ? !draft.trim() || !accountId : !adding }}
      onOk={() => create === 'bot' ? createBot() : change('crew.create', { employerBindingId: adding, ...(crewName.trim() ? { name: crewName.trim() } : {}) })}>
      {create === 'bot' ? <Space direction="vertical" className="full-width">
        <Input aria-label="Bot name" placeholder="Bot name" maxLength={100} value={draft} onChange={event => setDraft(event.target.value)} />
        <Select className="full-width" aria-label="Linked account" placeholder="Choose a stopped, linked account" showSearch optionFilterProp="label"
          value={accountId || undefined} options={data.accounts.filter(a => a.ready).map(option)} onChange={setAccount} />
        <Link to={accountsPath}>Manage available accounts</Link>
      </Space> : <Space direction="vertical" className="full-width">
        <Input aria-label="Crew name" placeholder="Crew name (optional)" maxLength={100} value={crewName} onChange={event => setCrewName(event.target.value)} />
        {picker}
      </Space>}
    </Modal>}
    {overview.crews.map(crew => {
      const bots = members(crew).flatMap(binding => botFor(binding) ?? []);
      if (needle && !matchesCrew(crew) && !bots.some(matches)) return null;
      return <Section key={crew.id} title="Crew" flush>
        <div className="m-list roster-identities roster-crew">
          <EntityRow title={crew.name ?? (bots.map(b => b.name).join(' + ') || 'Review crew')} leading={<RowIcon><Users size={18} /></RowIcon>}
            subtitle="Members, assignments, coverage and handover" onClick={() => select(crew.id)} />
          {bots.map(rosterRow)}
        </div>
      </Section>;
    })}
    {!!independent.length && <Section title="Independent bots" flush><div className="m-list roster-identities">
      {independent.map(rosterRow)}
    </div></Section>}
    {!data.bots.some(matches) && !overview.crews.some(matchesCrew) && <Empty description={needle ? 'No matching bots' : 'Create a bot using a linked account.'} />}
  </div>;
}

function RemoveMember(props: { hasRules: boolean; crew: Crew; binding: Binding; onCancel: () => void; onRemoved: () => void }) {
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
    {props.hasRules && <p>This bot will lose any assignments it inherits from this crew. Individual choices and exclusions stay in place.</p>}
    <p>{impact?.detail ?? 'This bot has already left the crew.'}</p>
    {error && <Alert type="warning" message={error} showIcon />}
    <Form form={form} layout="vertical" disabled={busy} onFinish={submit} onFinishFailed={() => input.current?.focus()}>
      <Form.Item name="reason" label="Reason" rules={[{ required: true, whitespace: true, message: 'Enter a reason.' }]}>
        <Input.TextArea ref={input} autoSize={{ minRows: 2, maxRows: 6 }} />
      </Form.Item>
    </Form>
  </Modal>;
}

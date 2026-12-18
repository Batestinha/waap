import { useFeedback } from "#ui";
import { StringListInput } from '../../components/SchemaForm';
import { useState } from 'react';
import { Alert, Button, Checkbox, Empty, Input, ConfirmAction, ComboBox, Space, LoadingIndicator, Switch, ViewTabs } from '#ui';
import { Link, useSearchParams } from 'react-router-dom';
import { Plus, RefreshCw } from "#ui/icons";
import type { RoutedPageProps } from '../../app/routes';
import { errorMessage, withQueryParams } from '../../api/client';
import { Section, EntityRow, SettingRow } from '../../components/modern';
import { PageSearch } from '../../components/PageSearch';
import { PageViewSelector } from '../../components/PageViewSelector';
import { option, postBot, useBotLibrary, type Directory } from '../runtime/CrewRuleEditor';
import { ProfileEditor } from './ScopesPage';

type Unit = Directory['units']['managed'][number];
type Editor = { page: RoutedPageProps; data: Directory; reload: () => void };
const types = { COMMUNITY: 'Community', GROUP: 'Group', PERSONAL: 'Personal', ACCOUNT: 'Bot' };
const parties = (data: Directory) => [
  ...data.units.crews.map(c => ({ label: 'Crew · ' + c.name, value: 'crew:' + c.id })),
  ...data.bots.map(b => ({ label: 'Solo · ' + b.name, value: 'solo:' + b.id }))
];
const party = (key: string) => key.startsWith('crew:') ? { crewId: key.slice(5) } : { soloBotId: key.slice(5) };
export const coverageLabel = (n: number) => n ? n + (n === 1 ? ' gap' : ' gaps') : 'Complete';

export function UnitLinks({ data, path, botId, crewId, coverage, joinCrew }: {
  data: Directory; path: string; botId?: string; crewId?: string; coverage?: boolean; joinCrew?: (id: string) => void
}) {
  const relevant = data.units.managed.filter(u => crewId ? u.owner.crewId === crewId : u.members.some(m => m.botId === botId));
  return <Section title={coverage ? 'Coverage' : 'Units'}>
    {relevant.map(u => <div key={u.id}>
      <Link to={withQueryParams(path, { unitId: u.id, tab: coverage ? 'coverage' : 'overview' })}>{u.name}</Link> · {types[u.kind]} · {u.responsible}
      {u.members.filter(m => !botId || m.botId === botId).map(m => <details key={m.botId}>
        <summary>{m.name} · {m.specialist ? 'Specialist' : 'Generalist'} · {u.profiles.find(p => p.id === m.profileId)?.name} · {coverageLabel(m.gaps)}</summary>
        {m.coverage.map(c => <div key={c.chatId}>{c.name} · {c.status}</div>)}
      </details>)}
    </div>)}
    {!relevant.length && <Empty description="No assigned units" />}
    {!coverage && <Space direction="vertical" className="full-width">
      <Link to={withQueryParams(path, { view: 'unassigned', party: crewId ? 'crew:' + crewId : 'solo:' + botId })}>
        {crewId ? 'Assign units to this crew' : 'Assign solo responsibility'}
      </Link>
      {joinCrew && <ComboBox className="full-width" aria-label="Join a unit’s crew" placeholder="Review joining a unit’s crew"
        searchable searchField="label" options={data.units.managed.filter(u => u.owner.crewId && !relevant.includes(u))
          .map(u => ({ label: u.name + ' · ' + u.responsible, value: u.id }))}
        onChange={id => { const crew = data.units.managed.find(u => u.id === id)?.owner.crewId; if (crew) joinCrew(crew); }} />}
    </Space>}
  </Section>;
}

export function UnitWorkspace({ page, chatId, initial, identityId }: {
  page: RoutedPageProps; chatId?: string; initial?: string; identityId?: string | null | undefined
}) {
  const { data, error, reload } = useBotLibrary(page.refreshKey);
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('');
  const [owner, setOwner] = useState('');
  const [bot, setBot] = useState('');
  const [gap, setGap] = useState(false);
  const [selection, select] = useState(params.get('party') ?? '');
  const [batch, choose] = useState<string[]>([]);
  const [draft, setPerson] = useState('');
  const person = identityId ?? draft;
  const [working, setWorking] = useState(false);
  const [failure, fail] = useState('');
  if (!data) return error ? <Alert tone="error" title={error} /> : <LoadingIndicator />;
  const { managed, unassigned } = data.units;
  const legacy = params.get('profileId');
  const exact = managed.find(u => u.profiles.some(p => p.id === legacy));
  const matches = exact ? [exact] : legacy ? managed.filter(u => u.profiles.some(p => p.importedFrom === legacy)) : [];
  const selected = chatId ? managed.find(u => u.chats.some(c => c.chatId === chatId) || identityId && u.id === 'direct:person:' + identityId)
    : managed.find(u => u.id === params.get('unitId')) ?? (matches.length === 1 ? matches[0] : undefined);
  const open = (unitId: string) => setParams({ unitId, ...(legacy && { profileId: legacy }) });
  if (selected) return <Space direction="vertical" className="full-width">
    {!chatId && <Button onClick={() => setParams({})}>All units</Button>}
    <UnitEditor key={[selected.id, params.get('tab'), legacy, initial].join('/')} unit={selected} page={page} data={data} reload={reload} initial={initial}
      requested={legacy} embedded={!!chatId} />
  </Space>;
  const create = async (target?: string) => {
    try {
      const result = await postBot<{ unitId: string }>({ party: party(selection), ...(target
        ? { action: 'manage', chatId: target } : { action: 'personal', identityId: person.trim() }) });
      fail(''); reload(); if (!chatId) open(result.unitId);
    } catch (e) { fail(errorMessage(e)); }
  };
  const assignBatch = async () => {
    setWorking(true); fail('');
    const completed = new Set<string>();
    try {
      for (const chatId of batch) {
        await postBot({ action: 'manage', chatId, party: party(selection) });
        completed.add(chatId);
      }
      setParams({});
    } catch (e) { fail(completed.size + ' assigned. ' + errorMessage(e)); }
    finally { setWorking(false); choose(batch.filter(id => !completed.has(id))); reload(); }
  };
  const awaiting = !!chatId || params.get('view') === 'unassigned';
  const query = search.trim().toLowerCase();
  const found = (fields: string[]) => fields.some(f => f.toLowerCase().includes(query));
  const rows = (matches.length ? matches : managed).filter(u => (!kind || kind === u.kind) && (!gap || u.gaps) &&
    (!owner || owner === (u.owner.crewId ? 'crew:' + u.owner.crewId : 'solo:' + u.owner.soloBotId)) &&
    (!bot || u.members.some(m => m.botId === bot)) && found([u.name, u.id, u.responsible, ...u.members.map(m => m.name),
      ...u.chats.flatMap(c => [c.name, c.chatId]), ...u.profiles.map(p => p.name)]));
  const candidates = unassigned.filter(c => (!chatId || c.chatId === chatId) && found([c.name, c.chatId, c.parentName ?? '']));
  return <div className="m-page">
    {!chatId && <>
      <PageViewSelector label="Unit directory" value={awaiting ? 'unassigned' : 'managed'}
        options={[{ value: 'managed', label: 'Managed' }, { value: 'unassigned', label: 'Unassigned' }]} onChange={view => setParams({ view })} />
      <PageSearch query={search} onQuery={setSearch} label="Find a unit, bot or chat" />
    </>}
    {failure && <Alert tone="error" title={failure} />}
    {awaiting ? <>
      <Section title="Assign responsibility">
        <ComboBox className="full-width" aria-label="Responsible party" placeholder="Choose a crew or solo bot" searchable searchField="label"
          value={selection || undefined} options={parties(data)} onChange={select} disabled={working} />
        {!chatId && <Space direction="vertical" className="full-width">
          <StringListInput optionsOnly ariaLabel="Units to assign" placeholder="Select one or more units"
            disabled={working} value={batch} onChange={choose}
            options={unassigned.filter(c => !c.parent && c.statuses.some(s => s === 'DISCOVERED' || s === 'ENROLLED'))
              .map(c => ({ value: c.chatId, label: c.name }))} />
          <ConfirmAction confirm={{ onPress: assignBatch }} title={'Assign ' + batch.length + ' units to ' + parties(data).find(p => p.value === selection)?.label + '?'}
            detail="Each unit gets a separate default profile. All serving members start as generalists.">
            <Button disabled={!batch.length || !selection} busy={working}>Assign selected units</Button>
          </ConfirmAction>
        </Space>}
        {(!chatId || identityId) && <Space wrap>
          <Input aria-label="Personal identity ID" placeholder="Verified identity ID" value={person} disabled={!!identityId} onChange={e => setPerson(e.target.value)} />
          <ConfirmAction confirm={{ onPress: () => create() }} title="Create a separately managed Personal unit?">
            <Button icon={<Plus size={16} />} disabled={!person || !selection}>Create Personal unit</Button>
          </ConfirmAction>
        </Space>}
      </Section>
      {[...new Set(candidates.map(c => c.parent ?? (c.community ? c.chatId : '')))].map(parent =>
        <Section key={parent} title={unassigned.find(c => c.chatId === parent)?.name ?? candidates.find(c => c.parent === parent)?.parentName ?? 'Independent groups'}>
          {candidates.filter(c => (c.parent ?? (c.community ? c.chatId : '')) === parent).map(c =>
            <SettingRow key={c.chatId} label={c.name} help={c.statuses.join(' · ')}>
              <ConfirmAction confirm={{ onPress: () => create(c.chatId) }} title={'Manage ' + c.name + ' with the selected party?'}>
                <Button disabled={working || !selection || !c.statuses.some(s => s === 'DISCOVERED' || s === 'ENROLLED')}>Assign</Button>
              </ConfirmAction>
            </SettingRow>)}
        </Section>)}
    </> : <>
      {matches.length > 1 && <Alert tone="info" title="This legacy profile has independent copies. Choose the owning unit." />}
      <Space wrap>
        <ComboBox aria-label="Unit type" value={kind} onChange={setKind} options={[{ label: 'All types', value: '' }, ...Object.entries(types).map(([value,label]) => ({ value,label }))]} />
        <ComboBox aria-label="Responsible party" value={owner} onChange={setOwner} searchable searchField="label" options={[{ label: 'All owners', value: '' }, ...parties(data)]} />
        <ComboBox aria-label="Serving bot" value={bot} onChange={setBot} searchable searchField="label" options={[{ label: 'All bots', value: '' }, ...data.bots.map(option)]} />
        <Checkbox checked={gap} onChange={e => setGap(e.target.checked)}>Coverage gaps</Checkbox>
      </Space>
      {rows.map(u => <EntityRow key={u.id} title={u.name} onClick={() => open(u.id)}
        subtitle={[types[u.kind], u.responsible, u.members.map(m => m.name).join(', '), u.profiles.filter(p => !p.retired).length + ' profiles', coverageLabel(u.gaps)].join(' · ')} />)}
      {!rows.length && <Empty description="No matching managed units" />}
    </>}
  </div>;
}

function UnitEditor({ page, data, reload, unit: u, initial, requested, embedded }: Editor & {
  unit: Unit; initial: string | undefined; requested: string | null; embedded: boolean
}) {
  const { toast } = useFeedback();
  const [params, setParams] = useSearchParams();
  const [tab, go] = useState(initial === 'language' ? 'profiles' : initial ?? (requested ? 'profiles' : params.get('tab') || 'overview'));
  const [language, showLanguage] = useState(initial === 'language' || params.get('scopeTab') === 'language');
  const [selected, pick] = useState(u.profiles.find(p => p.id === requested)?.id ?? u.profiles.find(p => p.importedFrom === requested)?.id ?? u.owner.defaultProfileId);
  const [name, rename] = useState('');
  const [source, copy] = useState('');
  const [target, handover] = useState('');
  const [unchecked, filter] = useState('all');
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const { owner } = u;
  const active = u.profiles.filter(p => !p.retired);
  const profile = u.profiles.find(p => p.id === selected) ?? active[0]!;
  const bindingId = u.members.find(m => m.profileId === profile.id)?.bindingId ?? u.members[0]?.bindingId;
  const change = async (action: string, values: Record<string, unknown>) => {
    setBusy(true); fail('');
    try {
      const result = await postBot<{ member?: boolean; admin?: boolean }>({ action, unitId: u.id, revision: owner.revision, ...values });
      if (action === 'repair') toast.info(result.admin ? 'Admin verified' : result.member ? 'Membership verified' : 'Membership missing');
      if (action === 'newProfile') { rename(''); copy(''); }
      reload();
    } catch (e) { fail(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const settings = (updates: Record<string,unknown>) => change('settings', { name: u.name, publicName: owner.publicName, acceptStrangers: owner.acceptStrangers, ...updates });
  const navigate = (next: string, id?: string, editLanguage = false) => {
    showLanguage(editLanguage);
    if (id) pick(id);
    go(next);
    if (!embedded) setParams({ unitId: u.id, tab: next, ...(editLanguage && { scopeTab: 'language' }), ...(next === 'profiles' && { profileId: id ?? selected }) }, { preventScrollReset: true });
  };
  const overview = <>
    <Section title="Responsibility" description={u.responsible}>
      {u.kind !== 'ACCOUNT' && <Space wrap>
        <ComboBox aria-label="New responsible party" placeholder="Hand over to…" value={target || undefined} searchable searchField="label"
          onChange={handover} options={parties(data).filter(o => o.value !== (owner.crewId ? 'crew:' + owner.crewId : 'solo:' + owner.soloBotId))} />
        <ConfirmAction confirm={{ onPress: () => change('handover', { party: party(target), confirm: true }) }} title={'Hand over ' + u.name + ' to ' + parties(data).find(p => p.value === target)?.label + '?'}
          detail={'Replace ' + u.members.map(m => m.name).join(', ') + ' across ' + u.chats.length + ' chats. New members start as generalists.'}>
          <Button disabled={busy || !target}>Review handover</Button>
        </ConfirmAction>
      </Space>}
    </Section>
    <Section title="Serving bots" description={'Default profile · ' + active.find(p => p.id === owner.defaultProfileId)?.name}>
      {u.members.map(m => <SettingRow key={m.botId} label={m.name} help={u.responsible + ' · ' + coverageLabel(m.gaps)}>
        <ComboBox aria-label={'Role for ' + m.name} value={m.profileId} disabled={busy} options={active.map(p => ({
          label: (p.id === owner.defaultProfileId ? 'Generalist · ' : 'Specialist · ') + p.name, value: p.id
        }))} onChange={id => change('role', { botId: m.botId, profileId: id === owner.defaultProfileId ? null : id })} />
        <Button variant="link" onClick={() => navigate('profiles', m.profileId)}>Edit profile</Button>
      </SettingRow>)}
    </Section>
  </>;
  const profiles = <Section title="Bot profiles">
    <ComboBox className="full-width" aria-label="Unit profile" value={profile.id} searchable searchField="label" onChange={id => navigate('profiles', id)}
      options={u.profiles.map(p => ({ value: p.id, label: p.name + (p.retired ? ' · Retired' : p.id === owner.defaultProfileId ? ' · Default' : '') }))} />
    <p>Used by {u.members.filter(m => m.profileId === profile.id).map(m => m.name).join(', ') || 'no serving bots'}</p>
    {!profile.retired && <Space wrap>
      <Input key={profile.id} aria-label="Profile name" defaultValue={profile.name} maxLength={100}
        onBlur={e => { if (e.target.value.trim() !== profile.name) void change('renameProfile', { profileId: profile.id, name: e.target.value }); }} />
      <ConfirmAction confirm={{ onPress: () => change('defaultProfile', { profileId: profile.id }) }} title="Apply this default to all generalists?">
        <Button disabled={busy || owner.defaultProfileId === profile.id}>Make default</Button>
      </ConfirmAction>
      <ConfirmAction confirm={{ onPress: () => change('retireProfile', { profileId: profile.id }) }} title={'Retire ' + profile.name + '?'}>
        <Button destructive disabled={busy || owner.defaultProfileId === profile.id || u.members.some(m => m.profileId === profile.id)}>Retire</Button>
      </ConfirmAction>
    </Space>}
    <details><summary>Create, duplicate or import</summary>
      <Input aria-label="New profile name" placeholder="Profile name" value={name} onChange={e => rename(e.target.value)} />
      <ComboBox className="full-width" searchable searchField="label" aria-label="Copy settings from" value={source} onChange={copy}
        options={[{ value: '', label: 'Empty profile' }, ...data.units.managed.flatMap(unit => unit.profiles.map(p => ({ value: p.id, label: unit.name + ' · ' + p.name }))),
          ...data.profiles.filter(p => !data.units.managed.some(unit => unit.profiles.some(q => q.id === p.id))).map(p => ({ value: p.id, label: 'Recovery · ' + p.name }))]} />
      <Button disabled={busy || !name.trim()} onClick={() => change('newProfile', { name, ...(source && { source }) })}>
        {source ? u.profiles.some(p => p.id === source) ? 'Duplicate' : 'Import independent copy' : 'Create'}</Button>
    </details>
    {!profile.retired && bindingId && <ProfileEditor key={profile.id} page={page} profileId={profile.id} runtimeBindingId={bindingId} language={language} />}
  </Section>;
  const coverage = <Section title="Chat coverage">
    <ComboBox aria-label="Filter coverage" value={unchecked} onChange={filter} options={['all','gaps','unchecked'].map(value => ({ value, label: value }))} />
    {u.members.map(m => <div key={m.botId}>
      <strong>{m.name}{!m.ready && m.specialist ? ' · Specialist unavailable' : !m.ready ? ' · Disconnected or restricted' : ''}</strong>
      {m.coverage.filter(c => unchecked === 'all' || (unchecked === 'gaps' ? c.status !== 'Complete' : c.status === 'Unchecked')).map(c => {
        const op = c.status === 'Missing membership' ? 'add' : c.status === 'Needs admin' ? 'promote' : 'refresh';
        const helper = u.members.find(b => b.ready && b.coverage.some(cell => cell.chatId === c.chatId && cell.status === 'Complete' &&
          (op === 'add' ? cell.cap?.canAddMembers : op === 'promote' ? cell.cap?.canPromoteDemote : true)));
        const label = op + ' ' + m.name + ' using ' + helper?.name;
        return <SettingRow key={c.chatId} label={c.name} help={c.status}>
          {helper && !['Excluded','Departed','Retired'].includes(c.status) ? <ConfirmAction confirm={{ onPress: () => change('repair', { botId: m.botId, via: helper.botId, operation: op, chatId: c.chatId, confirm: true }) }} title={label + ' in ' + c.name + '?'}>
            <Button disabled={busy}>{label}</Button></ConfirmAction> : <span>Check membership and administrator rights in WhatsApp.</span>}
        </SettingRow>;
      })}
    </div>)}
  </Section>;
  const policies = <Section title="Unit settings">
    <SettingRow label="Unit name"><Input defaultValue={u.name} aria-label="Unit name" maxLength={100}
      onBlur={e => { if (e.target.value.trim() !== u.name) void settings({ name: e.target.value }); }} /></SettingRow>
    {u.kind === 'ACCOUNT' && <SettingRow label="Self-chat commands" help="Only selected plugins can read ordinary notes.">
      <Switch aria-label="Enable self-chat commands" checked={!!data.bots.find(b => b.id === owner.soloBotId)?.routes.some(r => r.surface === 'self')}
        disabled={busy} onChange={enabled => change('selfChat', { enabled })} />
    </SettingRow>}
    {['GROUP','COMMUNITY'].includes(u.kind) && <>
      <SettingRow label="Public contact name"><Input defaultValue={owner.publicName ?? ''} maxLength={100} aria-label="Public contact name"
        onBlur={e => { const next = e.target.value.trim() || null; if (next !== owner.publicName) void settings({ publicName: next }); }} /></SettingRow>
      <SettingRow label="Stranger contact" help={owner.acceptStrangers ? 'Accept' : 'Ignore'}>
        <Switch aria-label="Accept strangers" disabled={busy || !owner.publicName} checked={owner.acceptStrangers} onChange={checked => settings({ acceptStrangers: checked })} />
      </SettingRow>
    </>}
    <Button onClick={() => navigate('profiles', owner.defaultProfileId, true)}>Edit default language and replies</Button>
  </Section>;
  return <div className="m-page">
    <h2>{u.name}</h2><p>{types[u.kind]} · {u.responsible} · {coverageLabel(u.gaps)}</p>
    <details><summary>Changes apply to {u.members.map(m => m.name).join(', ')} across {u.chats.length} managed chats</summary>
      {u.chats.map(c => <div key={c.id}>{c.name} · {c.origin}</div>)}
    </details>
    {error && <Alert tone="error" title={error} action={<Button icon={<RefreshCw size={15} />} onClick={reload}>Refresh</Button>} />}
    <ViewTabs value={tab} onValueChange={next => navigate(next)} views={[
      { key: 'overview', label: 'Overview', children: overview }, { key: 'profiles', label: 'Profiles', children: profiles },
      { key: 'coverage', label: 'Coverage', children: coverage }, { key: 'settings', label: 'Settings', children: policies }
    ]} />
  </div>;
}

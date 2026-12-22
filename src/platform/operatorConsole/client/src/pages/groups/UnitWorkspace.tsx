import { ScopeTransferPage } from './ScopeTransferPage';
import { UnitWork } from '../plugins/ConsoleExtensions';
import { PicturePicker } from '../../components/PicturePicker';
import { Avatar } from '#ui';
import { UnitAccessPanel } from './UnitAccessPanel';
import { WorkspaceTabs } from '../../components/WorkspaceTabs';
import { identityRenderers } from '../../components/AccountAvatar';
import { useFeedback } from "#ui";
import { HeaderSlot, useHeaderSlot } from '../../layout/HeaderSlots';
import { useEffect, useState } from 'react';
import { Alert, Button, Popover, ConfirmationDialog, Checkbox, Empty, Input, ConfirmAction, ComboBox, Space, LoadingIndicator, Switch } from '#ui';
import { Link, useSearchParams } from 'react-router-dom';
import { ListFilter } from '../../components/ActionSymbols';
import { Plus, RefreshCw } from "#ui/icons";
import type { RoutedPageProps } from '../../app/routes';
import { errorMessage, withQueryParams } from '../../api/client';
import { Section, EntityRow, SettingRow, ComboRow, EntryRow, ButtonRow } from '../../components/modern';
import { PageSearch } from '../../components/PageSearch';
import { PageViewSelector } from '../../components/PageViewSelector';
import { option, postBot, useBotLibrary, type Directory } from '../runtime/CrewRuleEditor';
import { ProfileEditor } from './ScopesPage';

type Unit = Directory['units']['managed'][number];
type Editor = { page: RoutedPageProps; data: Directory; reload: () => void };
const types = { COMMUNITY: 'Community', GROUP: 'Group', PERSONAL: 'Personal', BOT: 'Bot', SERVICE: 'Service', SHARED: 'Shared' };
const parties = (data: Directory) => [
  ...data.units.crews.map(c => ({ label: 'Crew · ' + c.name, value: 'crew:' + c.id })),
  ...data.bots.map(b => ({ label: 'Solo · ' + b.name, value: 'solo:' + b.id }))
];
const party = (key: string) => key.startsWith('crew:') ? { crewId: key.slice(5) } : { soloBotId: key.slice(5) };
export const coverageLabel = (n: number) => n ? n + (n === 1 ? ' gap' : ' gaps') : 'Covered';

export function coverageSummary(units: Unit[], unavailableRoles = 0) {
  const duties = units.flatMap(u => (u.duties ?? []).filter(d => d.current));
  const gaps = unavailableRoles + units.reduce((n, u) => n + u.gaps, 0);
  const attention = ['Critical', 'Approval required', 'Preparing assistance', 'Verifying'].find(s => duties.some(d => d.status === s && (s !== 'Approval required' || d.required)));
  if (gaps) return [coverageLabel(gaps), attention].filter(Boolean).join(' · ');
  return attention ?? (duties.some(d => d.status === 'Approval required') ? 'Covered · Assistance available' : 'Covered');
}
const readiness = (m: Unit['members'][number]) => m.ready ? 'Ready' : 'Disconnected or restricted';
const assistancePolicies = [
  { value: 'APPROVAL', label: 'Approval required' },
  { value: 'MEMBERSHIP', label: 'Automatic membership' },
  { value: 'ADMIN', label: 'Automatic membership and administration' }
];

export function UnitLinks({ data, path, botId, crewId, coverage, joinCrew }: {
  data: Directory; path: string; botId?: string; crewId?: string; coverage?: boolean; joinCrew?: (id: string) => void
}) {
  const relevant = data.units.managed.filter(u => crewId ? u.owner.crewId === crewId : u.members.some(m => m.botId === botId));
  return <Section boxed title={coverage ? 'Coverage' : 'Management Units'}>
    {relevant.map(u => <div key={u.id}>
      <EntityRow to={withQueryParams(path, { unitId: u.id, tab: coverage ? 'coverage' : 'overview' })}
        title={u.name} subtitle={[...new Set([types[u.kind], u.responsible, coverageSummary([u])])].join(' · ')} />
      {u.members.filter(m => !botId || m.botId === botId).map(m => <details className="pref-expander" key={m.botId}>
        <summary>{m.name} · {m.specialist ? 'Specialist' : 'Generalist'} · {u.profiles.find(p => p.id === m.profileId)?.name} · {readiness(m)}</summary>
        {m.coverage.map(c => <div key={c.chatId}>{c.name} · {c.lifecycle === 'Former' && c.status !== 'Former' ? 'Former · ' : ''}{c.status}</div>)}
      </details>)}
    </div>)}
    {!relevant.length && <Empty description="No assigned units" />}
    {!coverage && <>
      <ButtonRow><Link to={withQueryParams(path, { view: 'unassigned', party: crewId ? 'crew:' + crewId : 'solo:' + botId })}>
        {crewId ? 'Assign Management Units to This Crew…' : 'Assign Solo Responsibility…'}
      </Link></ButtonRow>
      {joinCrew && <ComboRow label="Join a Unit’s Crew"><ComboBox aria-label="Join a unit’s crew" placeholder="Review joining a unit’s crew"
        searchable searchField="label" options={data.units.managed.filter(u => u.owner.crewId && !relevant.includes(u))
          .map(u => ({ label: u.name + ' · ' + u.responsible, value: u.id }))}
        onChange={id => { const crew = data.units.managed.find(u => u.id === id)?.owner.crewId; if (crew) joinCrew(crew); }} /></ComboRow>}
    </>}
  </Section>;
}

export function UnitWorkspace({ page, chatId, initial, identityId }: {
  page: RoutedPageProps; chatId?: string; initial?: string; identityId?: string | null | undefined
}) {
  const selectionSlot = useHeaderSlot("selection");
  const tools = useHeaderSlot("workspaceActions");
  const { data, error, reload } = useBotLibrary(page.refreshKey);
  const [params, setParams] = useSearchParams();
  // Resolve profile bookmarks once, so the picker and Chats both follow the editor's unit.
  useEffect(() => {
    const profileId = params.get('profileId');
    if (!profileId || params.has('unitId') || chatId || !data) return;
    const owner = data.units.managed.find(unit => unit.profiles.some(profile => profile.id === profileId));
    if (owner) {
      const next = new URLSearchParams(params);
      next.set('unitId', owner.id);
      setParams(next, { replace: true });
    }
  }, [params, data, chatId, setParams]);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('');
  const [owner, setOwner] = useState('');
  const [bot, setBot] = useState('');
  const [botQuery, setBotQuery] = useState('');
  const [gap, setGap] = useState(false);
  const [selection, select] = useState(params.get('party') ?? '');
  const [selecting, setSelecting] = useState(false);
  const [dialog, setDialog] = useState<'personal' | 'batch' | 'single' | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [batch, choose] = useState<string[]>([]);
  const [unitName, setUnitName] = useState('');
  const [unitType, setType] = useState('SERVICE');
  const [draft, setPerson] = useState('');
  const person = identityId ?? draft;
  const [working, setWorking] = useState(false);
  const [failure, fail] = useState('');
  const partyHint = params.get('party');
  useEffect(() => {
    choose([]); setSelecting(false); setDialog(null); setBot('');
    select(partyHint ?? owner);
  }, [partyHint, owner]);
  useEffect(() => {
    if (!params.has('create')) return;
    setDialog('personal');
    setParams(prev => { const next = new URLSearchParams(prev); next.delete('create'); return next; }, { replace: true });
  }, [params, setParams]);
  if (!data) return error ? <Alert tone="error" title={error} /> : <LoadingIndicator />;
  const { managed, unassigned } = data.units;
  const legacy = params.get('profileId');
  const exact = managed.find(u => u.profiles.some(p => p.id === legacy));
  const matches = exact ? [exact] : legacy ? managed.filter(u => u.profiles.some(p => p.importedFrom === legacy)) : [];
  const relevant = managed.filter(u => u.chats.some(c => c.chatId === chatId) || identityId && u.ownerIdentityId === identityId);
  const selected = chatId ? managed.find(u => u.id === params.get('unitId')) ?? (relevant.length === 1 ? relevant[0] : undefined)
    : managed.find(u => u.id === params.get('unitId')) ?? (matches.length === 1 ? matches[0] : undefined);
  const directoryParams = () => Object.fromEntries([...params].filter(([key]) => ['owners', 'runtimeBindingId', 'account'].includes(key)));
  const open = (unitId: string) => setParams({ ...directoryParams(), unitId, ...(legacy && { profileId: legacy }) });
  if (chatId && relevant.length > 1 && !selected) return <Section title="Personal units">
    {relevant.map(unit => <EntityRow key={unit.id} title={unit.name} subtitle={unit.responsible} onClick={() => open(unit.id)} />)}
  </Section>;
  if (selected) return <Space direction="vertical" className="full-width">
    {!chatId && (!tools || params.has('returnTo')) && <Button onClick={() => setParams(directoryParams())}>All Management Units</Button>}
    <UnitEditor key={[selected.id, params.get('tab'), legacy, initial].join('/')} unit={selected} page={page} data={data} reload={reload} initial={initial}
      requested={legacy} embedded={!!chatId} />
  </Space>;
  const create = async (target?: string) => {
    setWorking(true);
    try {
      const result = await postBot<{ unitId: string }>({ party: party(selection), ...(target
        ? { action: 'manage', chatId: target } : unitType === 'PERSONAL' ? { action: 'personal', identityId: person.trim(), ...(unitName.trim() && { name: unitName.trim() }) }
          : { action: 'createUnit', kind: unitType, name: unitName.trim() }) });
      fail(''); setDialog(null); choose([]); reload(); if (!chatId || identityId) open(result.unitId);
    } catch (e) { fail(errorMessage(e)); }
    finally { setWorking(false); }
  };
  const assignBatch = async () => {
    setWorking(true); fail('');
    const completed = new Set<string>();
    try {
      for (const chatId of batch) {
        await postBot({ action: 'manage', chatId, party: party(selection) });
        completed.add(chatId);
      }
      setDialog(null); setSelecting(false); setParams(directoryParams());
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
  type Candidate = typeof unassigned[number];
  const eligible = (c: Candidate) => c.statuses.some(s => s === 'DISCOVERED' || s === 'ENROLLED');
  const name = (c: Pick<Candidate, 'name' | 'community'>) => !c.name || /^[\d-]+@/.test(c.name) ? (c.community ? 'Unnamed Community' : 'Unnamed Group') : c.name;
  const target = unassigned.find(c => c.chatId === batch[0]);
  const available = new Set(unassigned.filter(c => eligible(c) && !c.parent).map(c => c.chatId));
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  for (const c of unassigned) {
    if (labels.has(name(c))) duplicates.add(name(c));
    labels.add(name(c));
  }
  const candidateLabel = (candidate: Candidate) => duplicates.has(name(candidate)) || name(candidate) !== candidate.name
    ? name(candidate) + ' · ' + candidate.chatId : name(candidate);
  const filtered = Boolean(owner || kind || bot || gap);
  const filterLabel = filtered ? 'Filters Active' : 'Filters';
  const filters = <Popover trigger="click" title="Filter Management Units" content={<Space direction="vertical">
        <ComboBox aria-label="Responsible party filter" value={owner} onChange={setOwner} searchable searchField="label"
          options={[{ label: 'All owners', value: '' }, ...parties(data)]} />
        <ComboBox aria-label="Unit type" value={kind} onChange={setKind} options={[{ label: 'All types', value: '' }, ...Object.entries(types).map(([value,label]) => ({ value,label }))]} />
        {/* Only typed input is a search. ComboBox also emits the selected label after closing,
            which would hide the avatar and prefill the next search. */}
        <div onInput={event => { if (event.target instanceof HTMLInputElement) setBotQuery(event.target.value); }}>
          <ComboBox aria-label="Serving bot" value={bot} onChange={setBot}
            query={botQuery} onOpenChange={open => { if (!open) setBotQuery(''); }}
            {...identityRenderers(id => data.bots.filter(b => b.id === id).map(b => ({ name: b.name, src: b.avatar })))}
            searchable searchField="label" options={[{ label: 'All bots', value: '' }, ...data.bots.map(option)]} />
        </div>
        <Checkbox checked={gap} onChange={e => setGap(e.target.checked)}>Coverage gaps</Checkbox>
    </Space>}>
      <Button variant="text" aria-label={filterLabel} title={filterLabel} icon={<ListFilter size={16} />}
        className={filtered ? 'pref-success' : ''} />
    </Popover>;
  const add = <Button variant="text" icon={<Plus size={16} />} title="Create management unit"
    aria-label="Create management unit" onClick={() => {
      fail(''); setUnitName(''); setType(identityId ? 'PERSONAL' : 'SERVICE'); setDialog('personal');
    }} />;
  const assignmentActions = <>
    {!chatId && <Button variant="text" onClick={() => { choose([]); setSelecting(!selecting); }}>{selecting ? 'Cancel' : 'Select'}</Button>}
    {!selecting && (!chatId || identityId) && add}
  </>;
  const actionBar = selecting && <div className="pref-actions" role="toolbar" aria-label="Selection">
    <span role="status">{batch.length} selected</span>
    <Button variant="primary" disabled={!batch.length} onClick={() => { fail(''); setDialog('batch'); }}>Assign To…</Button>
  </div>;
  const candidates = unassigned.filter(c => (chatId || eligible(c) || showInactive) && (!chatId || c.chatId === chatId) && found([c.name, c.chatId, c.parentName ?? '']));
  return <div className="m-page pref-page">
    {!chatId && <>
      <PageViewSelector label="Unit directory"  value={awaiting ? 'unassigned' : 'managed'}
        options={[{ value: 'managed', label: 'Managed' }, { value: 'unassigned', label: 'Unassigned' }]} onChange={view => { choose([]); setSelecting(false); setParams(prev => { const next = new URLSearchParams(prev); next.set('view', view); next.delete('chatId'); return next; }); }} />
      <PageSearch query={search} onQuery={setSearch} label="Find a unit, bot or chat" />
      {!awaiting && (tools ? <HeaderSlot name="workspaceActions">{filters}{add}</HeaderSlot> : <>{filters}{add}</>)}
    </>}
    {failure && !dialog && <Alert tone="error" title={failure} />}
      {dialog && <ConfirmationDialog open title={dialog === 'personal' ? 'Create management unit' : dialog === 'batch'
        ? 'Assign ' + batch.length + (batch.length === 1 ? ' Unit' : ' Management Units') : 'Assign ' + (target ? candidateLabel(target) : 'Unavailable Unit')}
        onDismiss={() => { if (!working) { setDialog(null); fail(''); } }}
        confirm={{ label: dialog === 'personal' ? 'Create' : 'Assign', busy: working,
          disabled: !selection || (dialog === 'personal' ? unitType === 'PERSONAL' ? !person.trim() : !unitName.trim() : dialog === 'single' ? !target || !eligible(target) : !batch.length || batch.some(id => !available.has(id))),
          onPress: () => dialog === 'batch' ? assignBatch() : create(dialog === 'single' ? batch[0] : undefined) }}>
        {failure && <Alert tone="error" title={failure} />}
        <Section boxed>
          {dialog === 'personal' && <>
            {!identityId && <ComboRow label="Unit type"><ComboBox aria-label="New unit type" value={unitType}
              options={['SERVICE','SHARED','PERSONAL'].map(value => ({ value, label: types[value as keyof typeof types] }))} onChange={setType} /></ComboRow>}
            <EntryRow label="Unit name"><Input aria-label="New unit name" maxLength={100} value={unitName} onChange={e => setUnitName(e.target.value)} /></EntryRow>
            {unitType !== 'PERSONAL' && <p>{unitType === 'SERVICE' ? 'Receive enquiries or run a service without a group.' : 'Share work with selected people or other units.'} Starts as a private draft. Configure access before activating.</p>}
          </>}
          {dialog === 'personal' && unitType === 'PERSONAL' && <EntryRow label="Verified Identity ID">
            <Input aria-label="Verified identity ID" value={person} disabled={!!identityId || working} onChange={e => setPerson(e.target.value)} />
          </EntryRow>}
          <ComboRow label="Assign To">
            <ComboBox aria-label="Responsible party" placeholder="Crew or solo bot" searchable searchField="label"
              value={selection || undefined} options={parties(data)} onChange={select} disabled={working} />
          </ComboRow>
        </Section>
        Each unit gets a separate default profile. All serving members start as generalists.
      </ConfirmationDialog>}
    {awaiting ? <>
      {tools && !chatId ? <HeaderSlot name="workspaceActions">{assignmentActions}</HeaderSlot> : assignmentActions}
      {!chatId && <Section boxed><SettingRow label="Show Inactive Management Units"><Checkbox aria-label="Show Inactive Management Units" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} /></SettingRow></Section>}
      {!candidates.length && <Empty description="No matching unassigned units" />}
      {[...new Set(candidates.map(c => c.parent ?? (c.community ? c.chatId : '')))].map(parent =>
        <Section boxed key={parent} title={parent ? name(unassigned.find(c => c.chatId === parent) ?? {name: candidates.find(c => c.parent === parent)?.parentName ?? '', community: true}) : 'Independent Groups'}>
          {candidates.filter(c => (c.parent ?? (c.community ? c.chatId : '')) === parent).map(c =>
            <SettingRow key={c.chatId} label={name(c)} help={[
              duplicates.has(name(c)) || name(c) !== c.name ? c.chatId : null,
              ...c.statuses.map(s => s.slice(0,1).toUpperCase() + s.slice(1).toLowerCase().replaceAll('_', ' '))].filter(Boolean).join(' · ')}>
              {selecting ? <Checkbox aria-label={'Select ' + candidateLabel(c)} disabled={!!c.parent || !eligible(c)}
                checked={batch.includes(c.chatId)} onChange={e => choose(e.target.checked ? [...batch, c.chatId] : batch.filter(id => id !== c.chatId))} />
                : <Button variant="text" aria-label={'Assign ' + candidateLabel(c) + '…'} disabled={working || !eligible(c)} onClick={() => { choose([c.chatId]); fail(''); setDialog('single'); }}>Assign…</Button>}
            </SettingRow>)}
        </Section>)}
      {selectionSlot ? <HeaderSlot name="selection">{actionBar}</HeaderSlot> : actionBar}
    </> : <>
      {matches.length > 1 && <Alert tone="info" title="This legacy profile has independent copies. Choose the owning unit." />}
      <Section boxed title="Management Units">
        {rows.map(u => {
          const count = u.profiles.filter(p => !p.retired).length;
          const fields = new Set([types[u.kind], ...(u.owner.state !== 'ACTIVE' ? [u.owner.state] : []), u.responsible, u.members.map(m => m.name).join(', ')]);
          fields.delete(u.name);
          const unnamed = !u.name || /^[\d-]+@/.test(u.name);
          if (unnamed) fields.add(u.name || u.id);
          return <EntityRow key={u.id} leading={<UnitAvatar unit={u} />} title={unnamed ? 'Unnamed ' + types[u.kind] : u.name} onClick={() => open(u.id)}
            subtitle={<>{[...fields].filter(Boolean).join(' · ')} · {count} {count === 1 ? 'profile' : 'profiles'} · <span className={u.gaps ? 'pref-warning' : 'pref-success'}>{coverageSummary([u])}</span></>} />;
        })}
      </Section>
      {!rows.length && <Empty description="No matching managed units" />}
    </>}
  </div>;
}

function UnitAvatar({ unit, size = 36 }: { unit: Unit; size?: number }) {
  return <Avatar size={size} src={unit.avatar} alt={unit.name + ' unit picture'}>
    {unit.name.trim().slice(0, 1).toLocaleUpperCase()}
  </Avatar>;
}

function UnitEditor({ page, data, reload, unit: u, initial, requested, embedded }: Editor & {
  unit: Unit; initial: string | undefined; requested: string | null; embedded: boolean
}) {
  const { toast } = useFeedback();
  const [params, setParams] = useSearchParams();
  const [tab, go] = useState(initial === 'language' ? 'profiles' : initial ?? (params.get('tab') || (requested ? 'profiles' : 'overview')));
  const [language, showLanguage] = useState(initial === 'language' || params.get('scopeTab') === 'language');
  const [selected, pick] = useState(u.profiles.find(p => p.id === requested)?.id ?? u.profiles.find(p => p.importedFrom === requested)?.id ?? u.owner.defaultProfileId);
  const [name, rename] = useState('');
  const [source, copy] = useState('');
  const [target, handover] = useState('');
  const [unchecked, filter] = useState('all');
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const { owner } = u;
  const [policy, selectPolicy] = useState(owner.assistancePolicy ?? 'APPROVAL');
  const [search, setSearch] = useState('');

  const active = u.profiles.filter(p => !p.retired);
  const profile = u.profiles.find(p => p.id === selected) ?? active[0]!;
  const bindingId = u.members.find(m => m.profileId === profile.id)?.bindingId ?? u.members[0]?.bindingId;
  const change = async (action: string, values: Record<string, unknown>) => {
    setBusy(true); fail('');
    try {
      const result = await postBot<{ member?: boolean; admin?: boolean; reply?: string }>({ action, ...(action === 'enable' ? {} : action === 'run' ? { unitId: u.id }
        : { unitId: u.id, revision: owner.revision }), ...values });
      if (action === 'run') toast.info(result.reply || 'Task completed');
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
    if (!embedded) setParams({ ...Object.fromEntries([...params].filter(([key]) => ['owners', 'runtimeBindingId', 'account'].includes(key))), unitId: u.id, tab: next, ...(editLanguage && { scopeTab: 'language' }), ...(next === 'profiles' && { profileId: id ?? selected }) }, { preventScrollReset: true });
  };
  if (!embedded && tab === 'transfer' && (u.kind === 'COMMUNITY' || u.kind === 'GROUP')) return <>
    <Button onClick={() => navigate('overview')}>Back to {u.name}</Button>
    <ScopeTransferPage {...page} fixedUnit={u} runtimeContext={{ ...page.runtimeContext, selectedRuntimeBindingId: bindingId ?? '' }} />
  </>;
  const overview = <>
    <Section title="Appearance" description="Shown in WAAP. WhatsApp names and pictures stay unchanged.">
      <EntryRow label="Unit name"><Input key={u.name} defaultValue={u.name} aria-label="Unit name" maxLength={100}
        disabled={busy || owner.state === 'ARCHIVED'} onBlur={e => {
          const value = e.target.value.trim();
          if (!value) e.target.value = u.name;
          else if (value !== u.name) void change('appearance', { name: value });
        }} /></EntryRow>
      <SettingRow label="Unit picture" help="Choose a JPEG, PNG or WebP image.">
        <UnitAvatar unit={u} size={48} />
        <PicturePicker disabled={busy || owner.state === 'ARCHIVED'} onApply={({ url }) => void change('appearance', { name: u.name, avatar: url })} />
        {u.avatar && <Button disabled={busy || owner.state === 'ARCHIVED'} onClick={() => change('appearance', { name: u.name, avatar: null })}>Remove picture</Button>}
      </SettingRow>
    </Section>
    <Section title="Automatic read receipts">
      {(['groupReadReceipts', 'privateReadReceipts'] as const).map(field => {
        const group = field === "groupReadReceipts";
        const label = group ? "Groups" : "Private chats";
        return <SettingRow key={field} label={label} help={group ? "Each participating bot reads at a different time. Adjust timing in Accounts & Devices → Pacing." : "Only the receiving account marks messages read."}>
          <Switch aria-label={label} checked={owner[field]} disabled={busy} onChange={value => settings({ [field]: value })} />
        </SettingRow>;
      })}
    </Section>
    <Section title="Responsibility" description={u.responsible}>
      {u.kind !== 'BOT' && <Space wrap>
        <ComboBox aria-label="New responsible party" placeholder="Hand over to…" value={target || undefined} searchable searchField="label"
          onChange={handover} options={parties(data).filter(o => o.value !== (owner.crewId ? 'crew:' + owner.crewId : 'solo:' + owner.soloBotId))} />
        <ConfirmAction confirm={{ onPress: () => change('handover', { party: party(target), confirm: true }) }} title={'Hand over ' + u.name + ' to ' + parties(data).find(p => p.value === target)?.label + '?'}
          detail={'Replace ' + u.members.map(m => m.name).join(', ') + ' across ' + u.chats.length + ' chats. New members start as generalists.'}>
          <Button disabled={busy || !target}>Review handover</Button>
        </ConfirmAction>
      </Space>}
    </Section>
    {!embedded && (u.kind === 'COMMUNITY' || u.kind === 'GROUP') && <ButtonRow>
      <Link to={withQueryParams('/units/manage', { unitId: u.id, tab: 'transfer' })}>Transfer responsibility and queued work…</Link>
    </ButtonRow>}
    <Section title="Serving bots" description={'Default profile · ' + active.find(p => p.id === owner.defaultProfileId)?.name}>
      {u.members.map(m => <SettingRow key={m.botId} label={m.name} help={u.responsible + ' · ' + readiness(m)}>
        <ComboBox aria-label={'Role for ' + m.name} value={m.profileId} disabled={busy} options={active.map(p => ({
          label: (p.id === owner.defaultProfileId ? 'Generalist · ' : 'Specialist · ') + p.name, value: p.id
        }))} onChange={id => change('role', { botId: m.botId, profileId: id === owner.defaultProfileId ? null : id })} />
        <Button variant="link" onClick={() => navigate('profiles', m.profileId)}>Edit profile</Button>
      </SettingRow>)}
    </Section>
  </>;
  const profiles = <Section boxed title="Bot Profiles">
    <ComboRow label="Unit Profile" help={'Used by ' + (u.members.filter(m => m.profileId === profile.id).map(m => m.name).join(', ') || 'no serving bots')}>
    <ComboBox aria-label="Unit profile" value={profile.id} searchable searchField="label" onChange={id => navigate('profiles', id)}
      options={u.profiles.map(p => ({ value: p.id, label: p.name + (p.retired ? ' · Retired' : p.id === owner.defaultProfileId ? ' · Default' : '') }))} />
    </ComboRow>
    {!profile.retired && <>
      <EntryRow label="Profile Name"><Input key={profile.id} aria-label="Profile name" defaultValue={profile.name} maxLength={100}
        onBlur={e => { if (e.target.value.trim() !== profile.name) void change('renameProfile', { profileId: profile.id, name: e.target.value }); }} /></EntryRow>
      <Space wrap>
      <ConfirmAction confirm={{ onPress: () => change('defaultProfile', { profileId: profile.id }) }} title="Apply this default to all generalists?">
        <Button disabled={busy || owner.defaultProfileId === profile.id}>Make Default…</Button>
      </ConfirmAction>
      <ConfirmAction confirm={{ onPress: () => change('retireProfile', { profileId: profile.id }) }} title={'Retire ' + profile.name + '?'}>
        <Button destructive disabled={busy || owner.defaultProfileId === profile.id || u.members.some(m => m.profileId === profile.id)}>Retire…</Button>
      </ConfirmAction>
      </Space>
    </>}
    <details className="pref-expander"><summary>Create, Duplicate or Import</summary>
      <EntryRow label="New Profile Name"><Input aria-label="New profile name" placeholder="Profile name" value={name} onChange={e => rename(e.target.value)} /></EntryRow>
      <ComboRow label="Copy Settings From"><ComboBox searchable searchField="label" aria-label="Copy settings from" value={source} onChange={copy}
        options={[{ value: '', label: 'Empty profile' }, ...data.units.managed.flatMap(unit => unit.profiles.map(p => ({ value: p.id, label: unit.name + ' · ' + p.name }))),
          ...data.profiles.filter(p => !data.units.managed.some(unit => unit.profiles.some(q => q.id === p.id))).map(p => ({ value: p.id, label: 'Recovery · ' + p.name }))]} /></ComboRow>
      <Button disabled={busy || !name.trim()} onClick={() => change('newProfile', { name, ...(source && { source }) })}>
        {source ? u.profiles.some(p => p.id === source) ? 'Duplicate' : 'Import Independent Copy' : 'Create'}</Button>
    </details>
    {!profile.retired && ['SHARED','SERVICE','PERSONAL'].includes(u.kind) && <Section title="Direct conversations and tasks"
      description="Enable private replies only for plugins that should receive messages in this unit. Configure each plugin below.">
      {data.plugins.filter(p => p.environments.some(env => ['private','background','integration','console'].includes(env))).map(plugin => {
        const enabled = !!data.profiles.find(p => p.id === profile.id)?.pluginInstances.some(p => p.pluginId === plugin.pluginId);
        return <SettingRow key={plugin.pluginId} label={plugin.name} help={plugin.environments.join(' · ')}>
          <Switch aria-label={'Use ' + plugin.name} checked={enabled} disabled={busy}
            onChange={value => change('enable', { profileId: profile.id, pluginId: plugin.pluginId, enabled: value })} />
          {enabled && plugin.environments.includes('console') && u.kind !== 'PERSONAL' && u.members.filter(m => m.profileId === profile.id).map(m =>
            <Button key={m.botId} disabled={busy || owner.state !== 'ACTIVE'} onClick={() => change('run', { botId: m.botId, pluginId: plugin.pluginId })}>Run as {m.name}</Button>)}
        </SettingRow>;
      })}
    </Section>}
    {!profile.retired && bindingId && <ProfileEditor key={profile.id} page={page} profileId={profile.id} runtimeBindingId={bindingId} language={language} />}
  </Section>;
  const assistance = (u.duties ?? []).filter(d => [d.chat, d.kind, d.reason, d.target, d.via, d.status].join(' ').toLowerCase().includes(search.toLowerCase()));
  const dutyRows = (current: boolean) => assistance.filter(d => d.current === current).map(d => {
    const action = [d.operation, d.target, d.via && 'using ' + d.via].filter(Boolean).join(' ');
    const decide = (approve: boolean) => change('assistanceDecision', { requestId: d.id, version: d.version, approve, confirm: true });
    return <SettingRow key={d.id} label={[d.chat, d.kind, d.status].filter(Boolean).join(' · ')}
      help={[d.reason, action, new Date(d.updatedAt).toLocaleString()].filter(Boolean).join(' · ')}>
      {current && d.status === 'Approval required' && <Space>
        <ConfirmAction title={'Approve ' + action + ' in ' + d.chat + '? Access will be retained.'} confirm={{ onPress: () => decide(true) }}>
          <Button disabled={busy}>Approve</Button></ConfirmAction>
        <Button disabled={busy} onClick={() => void decide(false)}>Decline</Button>
      </Space>}
    </SettingRow>;
  });
  const coverage = <>
    <Section title="Crew assistance">
      <SettingRow label={coverageSummary([u])} help="Only unresolved duties count as gaps. Individual access is shown below.">
        <Button disabled={busy} onClick={reload}>Refresh</Button>
      </SettingRow>
      <Input aria-label="Search assistance" placeholder="Search assistance" value={search} onChange={e => setSearch(e.target.value)} />
      {dutyRows(true)}
      <details className="pref-expander"><summary>Recent assistance</summary>{dutyRows(false)}</details>
    </Section>
    <Section title="Chat readiness">
    <ComboBox aria-label="Filter coverage" value={unchecked} onChange={filter} options={['all','incomplete','unchecked','former'].map(value => ({ value, label: value }))} />
    {u.members.map(m => <div key={m.botId}>
      <strong>{m.name}{!m.ready && m.specialist ? ' · Specialist unavailable' : !m.ready ? ' · Disconnected or restricted' : ''}</strong>
      {m.coverage.filter(c => unchecked === 'former' ? ['Former','Dismantled'].includes(c.lifecycle)
        : !['Former','Dismantled'].includes(c.lifecycle) && (unchecked === 'all' || (unchecked === 'incomplete' ? c.status !== 'Complete' : c.status === 'Unchecked'))).map(c => {
        const op = c.status === 'Missing membership' ? 'add' : c.status === 'Needs admin' ? 'promote' : 'refresh';
        const helper = u.members.find(b => b.botId !== m.botId && b.ready && b.coverage.some(cell => cell.chatId === c.chatId && cell.status === 'Complete' &&
          (op === 'add' ? cell.cap?.canAddMembers : op === 'promote' ? cell.cap?.canPromoteDemote : true)));
        const label = op + ' ' + m.name + ' using ' + helper?.name;
        return <SettingRow key={c.chatId} label={c.name} help={c.status}>
          {helper && c.lifecycle === 'Current' && ['Missing membership','Needs admin','Unchecked'].includes(c.status) ? <ConfirmAction confirm={{ onPress: () => change('repair', { botId: m.botId, via: helper.botId, operation: op, chatId: c.chatId, confirm: true }) }} title={label + ' in ' + c.name + '?'}>
            <Button disabled={busy}>{label}</Button></ConfirmAction> : null}
        </SettingRow>;
      })}
    </div>)}
  </Section></>;
  const policies = <Section title="Unit settings">
    {owner.crewId && ['COMMUNITY','GROUP'].includes(u.kind) && <SettingRow label="Crew assistance"
      help="Access is retained after work finishes. Automatic membership allows voluntary returns. A removal or unknown departure needs review.">
      <Space wrap>
        <ComboBox aria-label="Crew assistance policy" value={policy} options={assistancePolicies} onChange={selectPolicy} />
        {policy !== owner.assistancePolicy && <ConfirmAction title={'Apply ' + assistancePolicies.find(p => p.value === policy)?.label + ' to ' + u.name + '?'}
          confirm={{ onPress: () => change('assistancePolicy', { policy, confirm: true }) }}><Button disabled={busy}>Apply policy</Button></ConfirmAction>}
      </Space>
    </SettingRow>}
    {u.kind === 'BOT' && <SettingRow label="Self-chat commands" help="Only selected plugins can read ordinary notes.">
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
  return <div className="m-page pref-page">
    <h2>{u.name}</h2><p>{types[u.kind]} · {owner.state} · {u.responsible} · {coverageSummary([u])}</p>
    <details className="pref-expander"><summary>Changes apply to {u.members.map(m => m.name).join(', ')} across {u.chats.length} managed {u.chats.length === 1 ? 'chat' : 'chats'}</summary>
      {u.chats.map(c => <div key={c.id}>{c.name} · {c.origin}</div>)}
    </details>
    {error && <Alert tone="error" title={error} action={<Button icon={<RefreshCw size={15} />} onClick={reload}>Refresh</Button>} />}
    <WorkspaceTabs label="Management Unit" value={tab} onValueChange={next => navigate(next)} views={[
      { key: 'overview', label: 'Overview', children: overview }, { key: 'profiles', label: 'Profiles', children: profiles },
      { key: 'work', label: 'Work', children: <UnitWork {...page} unit={u} /> },
      ...(u.kind === 'BOT' ? [] : [{ key: 'access', label: 'Access', children: <UnitAccessPanel unit={u} data={data} busy={busy} change={change} /> }]),
      { key: 'coverage', label: 'Coverage', children: coverage }, { key: 'settings', label: 'Settings', children: policies }
    ]} />
  </div>;
}

import type { BotDirectory } from '../../../../botDirectory';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import {
  useFormController, Field, useFeedback, Alert, Button, Checkbox, Empty, Form, Input, ConfirmationDialog, ConfirmAction, ComboBox, Space,
  ListDetail, useMediaQuery, WorkspaceCollection, LoadingIndicator, TextArea, AdwaitaBanner, DialogPanel,
} from "#ui";

import { HeaderSlot } from '../../layout/HeaderSlots';
import { coverageSummary, UnitLinks } from '../groups/UnitWorkspace';
import { BotDetails, availability } from './BotDirectoryPage';
import { option, postBot, useBotLibrary, type JoinPreview } from './botLibrary';
import { PageViewSelector } from '../../components/PageViewSelector';
import { PageSearch } from '../../components/PageSearch';
import { departureImpact, rosterIds } from '../../components/reviewState';
import { useEffect, useRef, useState } from 'react';

import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Users } from "../../components/ActionSymbols";
import { Pencil, Plus } from "#ui/icons";
import type { RoutedPageProps } from '../../app/routes';
import { useDirectoryRead } from '../../app/hooks';
import { ApiError, errorMessage, withQueryParams } from '../../api/client';
import { AccountAvatar, identityRenderers } from '../../components/AccountAvatar';
import { EntityRow, RowIcon, Section, EntryRow, ComboRow, ButtonRow } from '../../components/modern';
import { PageActions } from '../../components/PageActions';
import { BotConnections } from './FleetConnections';
import { pagePath, runAction } from '../crew/crewModel';

type Binding = { id: string; displayName: string | null; desiredRunning?: boolean; linked?: boolean;
  account?: { bot?: { id: string; name: string } | null; displayName: string | null; phoneNumber: string | null } | null };
type Crew = { id: string; relay?: Array<{ role: string; members: Array<{ bindingId: string; expectedSender: boolean }> }>; name?: string; employerBindingId: string; employer: Binding | null;
  workers: Array<{ bindingId: string; duties: string[]; binding: Binding | null }> };
type Overview = { crews: Crew[]; available: Binding[] };

const nameOf = (binding: Binding) => binding.account?.bot?.name ?? binding.account?.displayName ?? binding.displayName ?? binding.id;
const members = (crew: Crew) => [crew.employer, ...crew.workers.map(row => row.binding)].filter((row): row is Binding => Boolean(row));
const needsAttention = (binding: Binding) => !binding.desiredRunning ? 'Stopped' : !binding.linked ? 'Link required' : null;

export function CrewsPage(props: RoutedPageProps) {
  const [params] = useSearchParams();
  if (params.get('tab') === 'move' && params.has('unitId')) {
    const next = new URLSearchParams(params);
    next.set('tab', 'overview');
    return <Navigate replace to={'/units/manage?' + next} />;
  }
  const crews = props.page?.rendererOptions?.directory === 'crews';
  const destination = !params.has('botId') && params.has('crewId') && !crews ? 'fleet-crews' : params.has('botId') && crews ? 'crews' : '';
  const path = destination && pagePath(props, destination, '');
  if (path) return <Navigate replace to={path + '?' + params} />;
  return <CrewRoster {...props} key={props.page?.id} />;
}

function CrewRoster(props: RoutedPageProps) {
  const showCrews = props.page?.rendererOptions?.directory === 'crews';
  const split = useMediaQuery('(min-width: 840px)');
  const location = useLocation();
  const navigate = useNavigate();
  const [activeCrew, filterCrew] = useState('');
  const [status, filterStatus] = useState('all');
  const { toast } = useFeedback();
  const [params, setParams] = useSearchParams();
  const { data: overview, error, reload: load } = useDirectoryRead<Overview>('crew.overview', {}, props.refreshKey, props.onAuthLost);
  const [review, setReview] = useState(false);
  const [removal, setRemoval] = useState<{ crew: Crew; binding: Binding } | null>(null);

  const [specialties, setSpecialties] = useState<Record<string,string>>({});
  const [adding, setAdding] = useState(params.get('join') ?? '');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const directory = useBotLibrary(props.refreshKey);
  const [employer, setEmployer] = useState('');
  const [preview, setPreview] = useState<{ crewId: string; member: string; join: JoinPreview }>();
  const requestedCrew = params.get('crewId');
  const requestedMember = params.get('join');
  useEffect(() => {
    setAdding(requestedMember ?? '');
    setSpecialties({});
    setPreview(undefined);
    setRenaming(false);
    setRemoval(null);
  }, [requestedCrew, requestedMember]);
  const [draft, setDraft] = useState('');
  const [accountId, setAccount] = useState(params.get('newBot') ?? '');
  const [crewName, setCrewName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [create, setCreate] = useState<'bot' | 'crew' | undefined>(params.has('newBot') ? 'bot' : undefined);
  const closeCreate = () => {
    setCreate(undefined);
    if (params.has('newBot')) setParams({}, { replace: true });
  };
  const reload = () => { directory.reload(); load(); void props.runtimeContext.reload(); };
  const change = async (id: string, body: Record<string, unknown>) => {
    setBusy(true);
    try { await runAction(id, body); setAdding(''); setPreview(undefined); setCreate(undefined); setRenaming(false); reload(); }
    catch (failure) { toast.error(errorMessage(failure)); }
    finally { setBusy(false); }
  };
  if (error) return <Alert tone="error" title={error} action={<Button onClick={() => void load()}>Retry</Button>} />;
  if (directory.error) return <Alert tone="error" title={directory.error} action={<Button onClick={directory.reload}>Retry</Button>} />;
  if (!overview || !directory.data) return <LoadingIndicator />;
  const data = directory.data;
  const accountsPath = pagePath(props, 'whatsapp-accounts-providers', '/platform/accounts');
  const accountFor = (bot: DirectoryBot) => data.accounts.find(a => a.id === bot.whatsAppAccountId);
  type DirectoryBot = typeof data.bots[number];
  const botFor = (binding: Binding) => data.bots.find(b => b.id === binding.account?.bot?.id || accountFor(b)?.bindingId === binding.id);
  const select = () => setParams({});
  const botsPath = pagePath(props, 'crews', location.pathname);
  const crewsPath = pagePath(props, 'fleet-crews', location.pathname);
  const needle = search.toLocaleLowerCase().trim();
  const matches = (bot: DirectoryBot) => {
    const account = accountFor(bot);
    const memberships = overview.crews.filter(c => members(c).some(m => botFor(m)?.id === bot.id));
    return (!activeCrew || memberships.some(c => c.id === activeCrew)) &&
      (status === 'all' || (status === 'running' ? account?.running : account?.running === false)) &&
      [bot.name, bot.id, bot.whatsAppAccountId, account?.name, account?.bindingId, ...memberships.flatMap(c => [c.id, c.name, ...members(c).map(nameOf)])]
        .some(field => field?.toLocaleLowerCase().includes(needle));
  };
  const filteredBots = data.bots.filter(matches);
  const filteredCrews = overview.crews.filter(c => [c.id, c.name, ...members(c).map(nameOf)]
    .some(field => field?.toLocaleLowerCase().includes(needle)));
  const implicit = split && !['crewId', 'botId', 'runtimeBindingId', 'newBot'].some(k => params.has(k));
  const crewId = requestedCrew ?? (implicit && showCrews ? filteredCrews[0]?.id : undefined);
  const crew = overview.crews.find(row => row.id === crewId);
  const solo = overview.available.find(row => row.id === crewId);
  const bot = implicit && !showCrews ? filteredBots[0] : data.bots.find(b => b.id === params.get('botId') ||
    (!crewId && !params.has('botId') && accountFor(b)?.bindingId && accountFor(b)?.bindingId === params.get('runtimeBindingId')));
  const available = [...new Map([...overview.available, ...overview.crews.flatMap(members)].map(b => [b.id, b])).values()];
  const choices = available.filter(botFor).map(binding => ({ value: binding.id, label: nameOf(binding) }));
  const options = choices.filter(b => !crew || !members(crew).some(m => m.id === b.value));
  const join = preview && preview.crewId === crewId && preview.member === adding ? preview.join : undefined;
  const picker = <ComboBox<string> {...(adding ? { value: adding } : {})} aria-label="Available bot" placeholder="Choose a bot" options={options}
    disabled={busy} searchable searchField="label" onChange={id => { setAdding(id); setPreview(undefined); setSpecialties({}); }} style={{ minWidth: 180 }} />;
  const previewJoin = async () => {
    setBusy(true);
    try {
      if (crewId) setPreview({ crewId, member: adding, join: await postBot<JoinPreview>({ action: 'joinPreview', bindingId: adding, crewId }) });
    }
    catch (e) { toast.error(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const createBot = async () => {
    setBusy(true);
    try {
      const result = await postBot<{ id: string }>({ action: 'create', name: draft, accountId });
      setDraft(''); setAccount(''); setCreate(undefined); reload(); setParams({ botId: result.id });
    } catch (e) { toast.error(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const remove = (binding: Binding) => { if (crew) setRemoval({ crew, binding }); };
  const profilesPath = pagePath(props, 'scopes', '/settings/bot-profiles');
  const renderDetail = () => {
    if (bot) {
      const bindingId = accountFor(bot)?.bindingId;
      const memberships = overview.crews.filter(row => members(row).some(b => b.id === bindingId));
      const tab = params.get('tab') ?? 'overview';
      const units = data.units.managed.filter(u => u.members.some(m => m.botId === bot.id));
      const showMembers = (id: string, join?: string) => navigate(withQueryParams(crewsPath, {
        crewId: id, tab: 'members', join, returnTo: withQueryParams(botsPath, { botId: bot.id, tab })
      }));
      return <Space direction="vertical" className="full-width">
        <PageViewSelector label="Bot view" value={tab} options={[
          { value: 'overview', label: 'Overview' }, { value: 'crews', label: 'Crews' },
          { value: 'units', label: 'Management Units' }, { value: 'coverage', label: 'Coverage' }
        ]} onChange={next => setParams({ ...Object.fromEntries(params), botId: bot.id, tab: next })} />
        {tab === 'crews' ? <Section title="Crews">
          {overview.crews.map(c => <EntityRow key={c.id} title={c.name || members(c).map(nameOf).join(' + ')}
            subtitle={memberships.includes(c) ? (c.employerBindingId === bindingId ? 'Employer · manage membership' : 'Worker · manage membership') : 'Review joining'}
            to={withQueryParams(crewsPath, { crewId: c.id, join: memberships.includes(c) ? undefined : bindingId, tab: 'members',
              returnTo: withQueryParams(botsPath, { botId: bot.id, tab }) })} />)}
        </Section> : tab === 'units' || tab === 'coverage'
          ? <UnitLinks data={data} path={profilesPath} botId={bot.id} coverage={tab === 'coverage'}
              joinCrew={id => showMembers(id, bindingId)} />
          : <BotDetails key={bot.id} bot={bot} data={data} profilesPath={profilesPath} onChanged={reload}>
              <BotConnections {...props} data={data} accountId={bot.whatsAppAccountId} />
              <Section title="Responsibilities" flush>
                <div className="m-list">
                  <EntityRow title="Crews" subtitle={memberships.map(c => c.name || members(c).map(nameOf).join(' + ')).join(', ') || 'Solo bot'}
                    to={withQueryParams(botsPath, { botId: bot.id, tab: 'crews' })} />
                  <EntityRow title="Management Units" subtitle={units.length ? units.length + ' assigned · ' + coverageSummary(units) : 'None assigned'}
                    to={withQueryParams(botsPath, { botId: bot.id, tab: 'units' })} />
                </div>
              </Section>
            </BotDetails>}
      </Space>;
    }
    if (crew || solo) {
      const roster = crew ? members(crew) : [solo!];
      const bindingId = roster[0]?.id;
      const panels = [
            { value: 'overview', label: 'Overview', children: <Section title={crew?.name || roster.map(nameOf).join(' + ')}>
              {roster.map(b => <div key={b.id}>{nameOf(b)} · {needsAttention(b) || 'Running'}</div>)}
              {crew && <UnitLinks data={data} path={profilesPath} crewId={crew.id} />}
            </Section> },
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
                to={botFor(binding) ? withQueryParams(botsPath, { botId: botFor(binding)?.id, returnTo: withQueryParams(crewsPath, { crewId, tab: 'members' }) }) : undefined}
                trailing={crew ? <Button destructive variant="text" aria-label={`Remove ${nameOf(binding)}`} onClick={() => remove(binding)}>Remove</Button> : undefined} />)}</div>
              {crew && options.length ? <Space wrap>{picker}<Button busy={busy} disabled={!options.some(option => option.value === adding)}
                onClick={previewJoin}>Review membership</Button></Space> : null}
              {crew && join && <Section title="Joining this crew" description="Individual choices and exclusions stay in place.">
                {join.units.map(u => <div key={u.unitId}>{u.unit.name}
                  <ComboBox aria-label={'Joining role in ' + u.unit.name} value={specialties[u.unitId] ?? u.defaultProfileId}
                    options={u.unit.profiles.map(p => ({ label: (p.profileId === u.defaultProfileId ? 'Generalist · ' : 'Specialist · ') + p.profile.name, value: p.profileId }))}
                    onChange={id => { const next = { ...specialties }; if (id === u.defaultProfileId) delete next[u.unitId]; else next[u.unitId] = id; setSpecialties(next); }} />
                </div>)}
                <Button busy={busy} onClick={() => void change('crew.worker.add', { crewId, workerBindingId: adding, expected: join.revision, specialties })}>Add member</Button>
              </Section>}
              {crew && crew.workers.map(w => w.binding && <div key={'duties-' + w.bindingId}>
                <strong>{nameOf(w.binding)} · coordination duties</strong>
                {['standby', 'privateMessages'].map(duty => <Checkbox key={duty} checked={w.duties.includes(duty)} disabled={busy}
                  onChange={event => change('crew.worker.duties', { crewId, workerBindingId: w.bindingId,
                    duties: event.target.checked ? [...w.duties, duty] : w.duties.filter(d => d !== duty) })}>
                  {duty === 'standby' ? 'Standby' : 'Private delivery'}</Checkbox>)}
              </div>)}
              {crew && crew.workers.map(w => w.binding && <ConfirmAction confirm={{ onPress: () => change('crew.employer.swap', { crewId, workerBindingId: w.bindingId, reason: 'Operator handover from roster', confirm: true }) }} key={w.bindingId}
                title={'Make ' + nameOf(w.binding) + ' the employer?'}>
                <Button disabled={busy}>Hand over to {nameOf(w.binding)}</Button>
              </ConfirmAction>)}
              {solo ? <Button busy={busy} onClick={() => void change('crew.create', { employerBindingId: solo.id }).then(() => select())}>Create crew with this bot</Button> : null}
            </Section> },
            ...(crew ? [
              { value: 'units', label: 'Management Units', children: <UnitLinks data={data} path={profilesPath} crewId={crew.id} /> },
              { value: 'coverage', label: 'Coverage', children: <UnitLinks data={data} path={profilesPath} crewId={crew.id} coverage /> }
            ] : [])
      ];
      if (crew?.relay?.length) {
        const panel = panels.find(item => item.value === 'coverage');
        if (panel) panel.children = <>{panel.children}<Section title="Account duties">
          {crew.relay.map(duty => {
            const sender = duty.members.find(member => member.expectedSender);
            const binding = roster.find(m => m.id === sender?.bindingId);
            return <EntityRow key={duty.role} title={duty.role}
              subtitle={binding ? 'Covered · ' + nameOf(binding) : 'Coverage gap · No eligible sender'} />;
          })}
        </Section></>;
      }
      const active = panels.find(item => item.value === params.get('tab')) ?? panels[0];
      return <Space direction="vertical" className="full-width">
        {crew && renaming && <ConfirmationDialog confirm={{ label: "Save name", onPress: () => change('crew.rename', { crewId: crew.id, name: crewName.trim() }), busy: busy, disabled: !crewName.trim() }} open title="Rename crew" onDismiss={() => setRenaming(false)}>
          <Input aria-label="Crew name" maxLength={100} value={crewName} onChange={event => setCrewName(event.target.value)} />
        </ConfirmationDialog>}
        {removal && removal.crew.id === crewId && <RemoveMember {...removal}
          hasUnits={data.units.managed.some(u => u.owner.crewId === crewId)}
          onCancel={() => setRemoval(null)}
          onRemoved={() => { setRemoval(null); reload(); }} />}
        {active && <PageViewSelector label="Crew view" value={active.value}
          onChange={tab => setParams({ ...Object.fromEntries(params), crewId: crewId!, tab })} options={panels} />}
        {active?.children}
      </Space>;
    }
    return null;
  };
  const detail = renderDetail();
  const rosterRow = (bot: DirectoryBot) => {
    const account = accountFor(bot);
    const units = data.units.managed.filter(u => u.members.some(m => m.botId === bot.id));
    const crews = overview.crews.filter(c => members(c).some(m => botFor(m)?.id === bot.id));
    const assignments = [
      crews.map(c => c.name || members(c).map(nameOf).join(' + ')).join(', '),
      units.length + (units.length === 1 ? ' unit' : ' units')
    ].filter(Boolean).join(' · ');
    return <EntityRow key={bot.id} title={bot.name} leading={<AccountAvatar name={bot.name} src={bot.avatar} size={38} />}
      subtitle={<><span className={account && !account.running ? 'pref-error' : undefined}>{availability(account)}</span>
        {' · '}{assignments}
        </>}
      selected={bot.id === selectedBotId} to={withQueryParams(botsPath, { botId: bot.id })} />;
  };
  const selectedBotId = bot?.id;
  const canCreate = choices.length > 0;
  const directoryRows = showCrews ? filteredCrews.map(c => {
    const roster = members(c);
    const coverage = coverageSummary(data.units.managed.filter(u => u.owner.crewId === c.id),
      c.relay?.filter(role => !role.members.some(m => m.expectedSender)).length);
    return <EntityRow key={c.id} title={c.name || roster.map(nameOf).join(' + ')}
      leading={<RowIcon><Users size={18} /></RowIcon>} selected={c.id === crewId}
      subtitle={[c.name && roster.map(nameOf).join(', '), coverage].filter(Boolean).join(' · ')}
      to={withQueryParams(crewsPath, { crewId: c.id })} />;
  }) : filteredBots.map(rosterRow);
  return <>
    {(split || !detail) && <PageActions primary={showCrews ? { id: 'create-crew', label: 'Create Crew…', disabled: !canCreate,
      icon: <Plus size={16} />, run: () => { setEmployer(''); setCrewName(''); setCreate('crew'); } }
      : { id: 'create-bot', label: 'Create Bot…', icon: <Plus size={16} />, run: () => setCreate('bot') }} />}
    {(split || !detail) && <PageSearch query={search} onQuery={setSearch} label={showCrews ? 'Find a crew or member' : 'Find a crew, bot or account'} />}
    <ListDetail className="account-directory-workspace fleet-directory" selected={!!detail} list={<div className="m-page pref-page">
    {!showCrews && <Space wrap>
    <ComboBox aria-label="Filter bots by runtime" value={status} onChange={filterStatus}
      options={[{ value: 'all', label: 'All states' }, { value: 'running', label: 'Running' }, { value: 'stopped', label: 'Stopped' }]} />
    <ComboBox aria-label="Filter roster by crew" value={activeCrew} onChange={filterCrew}
      {...identityRenderers(id => {
        if (!id) return data.bots.map(bot => ({ name: bot.name, src: bot.avatar }));
        const crew = overview.crews.find(c => c.id === id);
        return crew ? members(crew).map(m => ({ name: nameOf(m), src: botFor(m)?.avatar })) : [];
      })}
      options={[{ value: '', label: 'All bots' }, ...overview.crews.map(c => ({ value: c.id, label: c.name || members(c).map(nameOf).join(' + ') }))]} />
    </Space>}
    <WorkspaceCollection className={'m-list ' + (showCrews ? 'roster-crew' : 'roster-identities')}>{directoryRows}</WorkspaceCollection>
    {!directoryRows.length && <Empty description={needle || activeCrew || status !== 'all' ? 'No matches' : showCrews ? 'No crews yet' : 'Create a bot using a linked account.'} />}
    </div>} detail={detail} />
    {data.pendingVoices > 0 && <HeaderSlot name="banner"><AdwaitaBanner action={<Button variant="text" onClick={() => setReview(true)}>Review</Button>}>
      {data.pendingVoices} {data.pendingVoices === 1 ? 'legacy voice awaits' : 'legacy voices await'} migration review.
    </AdwaitaBanner></HeaderSlot>}
    {review && <DialogPanel open title="Review Legacy Voices" onDismiss={() => setReview(false)}>
      <VoiceReview refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} />
    </DialogPanel>}
    {create && <ConfirmationDialog confirm={{ label: "Create", onPress: () => create === 'bot' ? createBot() : change('crew.create', { employerBindingId: employer, ...(crewName.trim() ? { name: crewName.trim() } : {}) }), busy: busy, disabled: create === 'bot' ? !draft.trim() || !data.accounts.some(a => a.id === accountId && a.ready) : !employer }} open onDismiss={closeCreate} title={create === 'bot' ? 'Create Bot' : 'Create Crew'}>
      <Section boxed>
        {create === 'bot' ? <>
          <EntryRow label="Bot Name"><Input aria-label="Bot name" maxLength={100} value={draft} onChange={event => setDraft(event.target.value)} /></EntryRow>
          <ComboRow label="Linked Account">
            <ComboBox aria-label="Linked account" placeholder="Choose a stopped, linked account" searchable searchField="label"
              value={accountId || undefined} options={data.accounts.filter(a => a.ready).map(option)} onChange={setAccount} />
          </ComboRow>
          <ButtonRow><Link to={withQueryParams(accountsPath, { connect: 'external' })}>Connect account</Link></ButtonRow>
          <ButtonRow><Link to={accountsPath}>Manage Available Accounts</Link></ButtonRow>
        </> : <>
          <EntryRow label="Crew Name"><Input aria-label="Crew name" placeholder="Optional" maxLength={100} value={crewName} onChange={event => setCrewName(event.target.value)} /></EntryRow>
          <ComboRow label="Available Bot">
            <ComboBox aria-label="Available bot" placeholder="Choose a bot" options={choices}
              disabled={busy} searchable searchField="label" value={employer || undefined} onChange={setEmployer} />
          </ComboRow>
        </>}
      </Section>
    </ConfirmationDialog>}
  </>;
}

function VoiceReview(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'>) {
  const [pages, setPages] = useState<string[]>(['']);
  const path = '/api/v1/bots?view=legacy-voices&after=' + encodeURIComponent(pages.at(-1)!);
  const state = usePageData<Awaited<ReturnType<BotDirectory['pendingVoices']>>>(path, props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={state}>{({ voices, next }) => <>
    <Section boxed title="Voices Without an Owner" description="Review the original profile and unit before choosing an owner. This list is read-only.">
      {voices.map(voice => <EntityRow key={voice.id} title={voice.name} subtitle={[
        voice.scope?.name || 'No original profile', voice.unit?.name || 'No unit',
        voice._count.assignments + (voice._count.assignments === 1 ? ' assignment' : ' assignments')
      ].join(' · ')} />)}
      {!voices.length && <Empty description="No more voices to review" />}
    </Section>
    <Space>
      {pages.length > 1 && <Button disabled={state.loading} onClick={() => setPages(pages.slice(0, -1))}>Previous</Button>}
      {next && <Button disabled={state.loading} onClick={() => setPages([...pages, next])}>Next</Button>}
    </Space>
  </>}</AsyncBoundary>;
}

function RemoveMember(props: { hasUnits: boolean; crew: Crew; binding: Binding; onCancel: () => void; onRemoved: () => void }) {
  const [crew, setCrew] = useState(props.crew);
  const form = useFormController<{ reason: string }>();
  const input = useRef<React.ComponentRef<typeof TextArea>>(null);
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
  return <ConfirmationDialog confirm={{ label: impact?.action ?? 'Remove', onPress: form.submit, busy: busy, destructive: true, disabled: !impact }} open title={`Remove ${nameOf(props.binding)} from this crew?`} onDismiss={() => { if (!busy) props.onCancel(); }}>
    {props.hasUnits && <p>This bot will stop serving the units assigned to this crew.</p>}
    <p>{impact?.detail ?? 'This bot has already left the crew.'}</p>
    {error && <Alert tone="warning" title={error} withIcon />}
    <Form controller={form} layout="vertical" disabled={busy} onValidSubmit={submit} onInvalidSubmit={() => input.current?.focus()}>
      <Field name="reason" label="Reason" rules={[{ required: true, whitespace: true, message: 'Enter a reason.' }]}>
        <TextArea ref={input} autoSize={{ minRows: 2, maxRows: 6 }} />
      </Field>
    </Form>
  </ConfirmationDialog>;
}

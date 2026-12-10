import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { CrewCoverage } from '../crew/CrewCoverage';
import { pagePath, useCrew } from '../crew/crewModel';
import { Alert, App, Button, Card, Collapse, Empty, Input, List, Radio, Select, Space, Statistic, Steps, Switch, Tabs, Tag, Tooltip, Typography } from 'antd';
import { ArrowRightLeft, ExternalLink, Plus, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { api, errorMessage } from '../../api/client';
import { ScopeTransferPage } from '../groups/ScopeTransferPage';

/**
 * Bot crews (user 11-30, redesigned 12-01, under Settings since 12-02): an employer bot and the workers that help it. Tabs for the crew at a
 * glance, a guided takeover (move each community to the worker with Move a community, then make it the employer) and
 * what the crew did in the last 24 h. Every change is an operator-console action; removals and the employer swap are
 * dangerous and ask for their reason in the confirmation itself.
 */
type Binding = { id: string; displayName: string | null; desiredRunning?: boolean; lastReadyAt?: string | null; linked?: boolean;
  sendsLoginCodes?: boolean; account?: { displayName: string | null; phoneNumber: string | null } | null;
  servedRoles?: Array<{ role: string; since: string; lastAt: string }> };
type Gap = { chatId: string; displayName: string; state: 'known' | 'unknown'; member: boolean; admin: boolean; checkedAt: string | null };
type Readiness = { running: boolean; lastReadyAt: string | null; ready: boolean; configDrift: string[];
  groups: { total: number; member: number; admin: number; unknown: number; gaps: Gap[] } };
type Worker = { bindingId: string; duties: string[]; addedAt: string; binding: Binding | null; readiness: Readiness; ownsCommunities: number };
type Community = { id: string; name: string; kind: string };
type Activity = { since: string; expiredToGroup: number; workers: Array<{ bindingId: string; sent: number; waiting: number; backWithEmployer: number }> };
type RelayMember = { bindingId: string; standing: 'employer' | 'standby'; running: boolean; ready: boolean; readySince: string | null;
  expectedSender: boolean; drained: { roles: string[]; at: string; by: string; reason: string } | null; relayCheckedAt: string | null; relayedAt: string | null };
type RelayRole = { role: string; members: RelayMember[] };
type Distribution = 'crewOrder' | 'synergetic';
type StartingDefault = { capturedFrom: string; capturedAt: string; chats: Array<{ chatId: string; botProfileId: string | null }>;
  people: Array<{ identityId: string; botProfileIds: string[] | null }> };
type DefaultPlan = { chats: Array<{ chatId: string; botProfileId: string | null }>; people: Array<{ identityId: string; botProfileIds: string[] | null }> };
type Crew = { id: string; employerBindingId: string; employer: Binding | null; workers: Worker[]; communities: Community[]; activity: Activity; createdAt: string;
  relay?: RelayRole[]; distribution?: Distribution; chatDistribution?: Record<string, Distribution>; startingDefault?: StartingDefault;
  sharedData?: { since: string; by: string } };
type Overview = { crews: Crew[]; available: Binding[]; duties: string[]; profilesV2?: boolean };
const DISTRIBUTIONS: Array<{ value: Distribution; label: string; help: string }> = [
  { value: 'crewOrder', label: 'Crew order', help: 'The employer first; the next bot only when the one before cannot (not running, out of pace, or slower than a few seconds).' },
  { value: 'synergetic', label: 'Synergetic', help: 'The bot whose pace lets it answer soonest, spread evenly among equally quick bots, to cut waiting.' }
];

const ACTION = (id: string) => `/api/v1/operator-console/actions/${id}`;
const CREWS_PATH = '/bot/crews';
const nameOf = (binding: Binding | null | undefined, fallback = '—') => binding ? binding.account?.displayName ?? binding.displayName ?? binding.id : fallback;
const label = (binding: Binding | null | undefined, fallback = '—') => binding
  ? `${nameOf(binding)}${binding.account?.phoneNumber ? ` (${binding.account.phoneNumber})` : ''}` : fallback;
const DUTIES: Record<string, { title: string; help: string }> = {
  standby: { title: 'Standby', help: 'Ready to take over: kept in the employer\'s groups, sends nothing.' },
  privateMessages: { title: 'Share private messages', help: 'Sends some of the employer\'s background private messages, within its own limits, so no single number sends in bulk.' }
};

async function run<T>(id: string, body: Record<string, unknown>): Promise<T> {
  const response = await api<{ result: T }>(ACTION(id), { method: 'POST', bodyJson: body });
  return response.result;
}

const ROLE_NAMES: Record<string, string> = { 'login-codes': 'login codes' };
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const ago = (iso: string) => {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return seconds < 90 ? `${seconds} s ago` : seconds < 5_400 ? `${Math.round(seconds / 60)} min ago` : when(iso);
};
/** The relay checks every bot on its list every 2 s; each bot records that at most once a minute. */
const RELAY_CHECK_STALE_MS = 3 * 60_000;
const relayChecked = (member: RelayMember) => Boolean(member.relayCheckedAt && Date.now() - Date.parse(member.relayCheckedAt) < RELAY_CHECK_STALE_MS);

/** How the crew relay stands with one crew bot for one role: what it does now, and when the relay was last in touch. */
function RelayStatus(props: { member: RelayMember; roleName: string }): ReactElement {
  const { member, roleName } = props;
  const tag = member.drained ? <Tag>Taken out</Tag>
    : !member.running ? <Tag>Not running</Tag>
    : member.expectedSender ? <Tooltip title={`The relay sends the ${roleName} from this bot: the employer while it is ready, otherwise a ready standby.`}><Tag color="green">Sending {roleName}</Tag></Tooltip>
    : member.ready ? <Tooltip title={member.standing === 'employer' ? 'Back and ready: the relay gives it the role again once it has been ready for 30 s.' : 'Ready to stand in while the employer is down.'}>
      <Tag color="blue">{member.standing === 'employer' ? 'Ready, takes over again shortly' : 'Ready to stand in'}</Tag></Tooltip>
    : <Tag color="orange">Not ready</Tag>;
  const contact = relayChecked(member)
    ? `Relay checked it ${ago(member.relayCheckedAt!)}`
    : `The relay has not checked it${member.relayCheckedAt ? ` since ${when(member.relayCheckedAt)}` : ''}: it is not on the relay's list, or the relay is stopped`;
  return <Space direction="vertical" size={2}>
    {tag}
    <Typography.Text type={relayChecked(member) || !member.running ? 'secondary' : 'warning'}>
      {contact}{member.relayedAt ? ` · last request through the relay ${ago(member.relayedAt)}` : ''}
    </Typography.Text>
    {member.drained ? <Typography.Text type="secondary">Taken out by {member.drained.by} on {when(member.drained.at)}: {member.drained.reason}</Typography.Text> : null}
  </Space>;
}

function BotTags(props: { binding: Binding | null | undefined; running?: boolean | undefined; standby?: boolean | undefined }): ReactElement {
  const running = props.running ?? props.binding?.desiredRunning ?? false;
  // A standby's latest stand-in for its employer in the last 24 h (the crew relay sent it the role's requests).
  const recent = (props.binding?.servedRoles ?? []).filter(served => Date.now() - Date.parse(served.lastAt) < 86_400_000);
  return <Space size={4} wrap>
    <Tag color={running ? 'success' : 'default'}>{running ? 'Running' : 'Stopped'}</Tag>
    {props.binding?.linked === false ? <Tag color="warning">Not linked</Tag> : null}
    {props.binding?.sendsLoginCodes ? (props.standby
      ? <Tooltip title="Set up to send the deployment's sign-in codes while the employer is down; the crew relay switches by itself."><Tag color="purple">Stands in for login codes</Tag></Tooltip>
      : <Tooltip title="This bot sends the deployment's sign-in codes."><Tag color="purple">Sends login codes</Tag></Tooltip>) : null}
    {recent.map(served => <Tooltip key={served.role} title={`Stood in for the employer from ${when(served.since)} to ${when(served.lastAt)}.`}>
      <Tag color="orange">Served {ROLE_NAMES[served.role] ?? served.role} {when(served.lastAt)}</Tag>
    </Tooltip>)}
  </Space>;
}

export function CrewsPage(props: RoutedPageProps): ReactElement {
  const { modal, message } = App.useApp();
  const selected = useCrew(props);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [employer, setEmployer] = useState<string | undefined>();
  const [adding, setAdding] = useState<Record<string, string | undefined>>({});
  const [takeover, setTakeover] = useState<Record<string, string | undefined>>({});
  const reasonRef = useRef('');

  const load = useCallback(async () => {
    setError(null);
    try { setOverview(await run<Overview>('crew.overview', {})); } catch (failure) { setError(errorMessage(failure)); }
  }, []);
  useEffect(() => { void load(); }, [load, props.refreshKey]);

  const act = async (id: string, body: Record<string, unknown>) => {
    setBusy(id);
    try { await run(id, body); message.success('Done'); await load(); } catch (failure) { message.error(errorMessage(failure)); } finally { setBusy(null); }
  };
  /** Dangerous actions: the reason is asked for in the confirmation and kept in the audit log. */
  const confirmWithReason = (id: string, body: Record<string, unknown>, title: string, content: string) => {
    reasonRef.current = '';
    modal.confirm({
      title, icon: <ShieldAlert size={20} />, okText: 'Confirm', okButtonProps: { danger: true },
      content: <Space direction="vertical" className="full-width">
        <Typography.Paragraph>{content}</Typography.Paragraph>
        <Input.TextArea autoFocus rows={2} placeholder="Reason (kept in the audit log)" onChange={event => { reasonRef.current = event.target.value; }} />
      </Space>,
      onOk: async () => {
        const reason = reasonRef.current.trim();
        if (!reason) { message.error('Give a reason.'); throw new Error('reason required'); }
        await act(id, { ...body, reason, confirm: true });
      }
    });
  };
  const setDuty = (crew: Crew, worker: Worker, duty: string, on: boolean) => {
    const duties = on ? [...new Set([...worker.duties, duty])] : worker.duties.filter(value => value !== duty);
    const apply = () => act('crew.worker.duties', { crewId: crew.id, workerBindingId: worker.bindingId, duties });
    if (duty === 'privateMessages' && on) {
      modal.confirm({ title: `Let ${nameOf(worker.binding)} send private messages for ${nameOf(crew.employer)}?`,
        content: 'Some of the employer\'s background private messages (welcomes, reminders) will go out from this worker\'s number, counted against the worker\'s own daily limits. Replies to them arrive at the worker.',
        okText: 'Share private messages', onOk: apply });
      return;
    }
    void apply();
  };

  /** Takes a crew bot out of a relayed role, or puts it back: dangerous, so confirmed with a reason. */
  const setDrained = (crew: Crew, role: RelayRole, member: RelayMember, drained: boolean) => {
    const binding = member.standing === 'employer' ? crew.employer : crew.workers.find(worker => worker.bindingId === member.bindingId)?.binding;
    const name = nameOf(binding, member.bindingId);
    const roleName = ROLE_NAMES[role.role] ?? role.role;
    const others = role.members.filter(other => other.bindingId !== member.bindingId && other.ready).map(other => nameOf(
      other.standing === 'employer' ? crew.employer : crew.workers.find(worker => worker.bindingId === other.bindingId)?.binding, other.bindingId));
    const content = !drained
      ? `The relay may send the ${roleName} from ${name} again once it is ready${member.standing === 'employer' ? ' (after 30 s ready, it takes them back from the standby)' : ''}.`
      : member.expectedSender
        ? others.length
          ? `The relay sends the ${roleName} from ${others.join(', ')} instead, within a few seconds.`
          : `No other bot of this crew can send the ${roleName} now: they stop until you put ${name} back or another bot is ready.`
        : `The relay sends no ${roleName} from ${name} until you put it back, not even while the others are down.`;
    confirmWithReason('crew.role.drain', { bindingId: member.bindingId, role: role.role, drained },
      drained ? `Take ${name} out of the ${roleName}?` : `Put ${name} back into the ${roleName}?`, content);
  };

  const relaySection = (crew: Crew, role: RelayRole) => {
    const roleName = ROLE_NAMES[role.role] ?? role.role;
    const nameFor = (member: RelayMember) => label(member.standing === 'employer' ? crew.employer
      : crew.workers.find(worker => worker.bindingId === member.bindingId)?.binding, member.bindingId);
    return <div key={role.role} className="crew-relay">
      <Typography.Text strong>{roleName.charAt(0).toUpperCase() + roleName.slice(1)} through the crew relay</Typography.Text><br />
      <Typography.Text type="secondary">The host's crew relay sends them from the employer while it is ready, and from a ready standby while it is not.</Typography.Text>
      {!role.members.some(member => member.ready) ? <Alert className="crew-relay-alert" type="error" showIcon message={`No bot of this crew can send the ${roleName} now.`} /> : null}
      {role.members.some(member => member.running) && !role.members.some(relayChecked)
        ? <Alert className="crew-relay-alert" type="warning" showIcon message="The crew relay has not checked any of these bots for a few minutes: it may be stopped." /> : null}
      <List size="small" dataSource={role.members} renderItem={member => <List.Item>
        <Space direction="vertical" className="full-width" size={4}>
          <Space wrap>
            <Typography.Text>{nameFor(member)}</Typography.Text>
            <Tag {...(member.standing === 'employer' ? { color: 'blue' } : {})}>{member.standing === 'employer' ? 'Employer' : 'Standby'}</Tag>
          </Space>
          <RelayStatus member={member} roleName={roleName} />
          <Space align="start">
            <Switch size="small" checked={!member.drained} loading={busy === 'crew.role.drain'} aria-label={`The relay may use it for the ${roleName}`}
              onChange={on => setDrained(crew, role, member, !on)} />
            <span><Typography.Text>The relay may use it</Typography.Text><br />
              <Typography.Text type="secondary">Off takes it out of the {roleName} by hand, for maintenance or a bot that misbehaves.</Typography.Text></span>
          </Space>
        </Space>
      </List.Item>} />
    </div>;
  };

  /** Bot Profiles: how crew bots share a chat, and the setup new crew bots start from. */
  const previewDefault = async (crew: Crew, bindingId: string, name: string) => {
    try {
      const plan = await run<DefaultPlan>('crew.default.preview', { crewId: crew.id, bindingId });
      if (!plan.chats.length && !plan.people.length) { message.info(`${name} already has a choice everywhere the starting default names.`); return; }
      modal.confirm({
        title: `Apply the starting default to ${name}?`, okText: 'Apply',
        content: <Space direction="vertical">
          <Typography.Text>Adds only where {name} has no choice yet; nothing it already has changes.</Typography.Text>
          <Typography.Text>{plan.chats.length} {plan.chats.length === 1 ? 'chat' : 'chats'}: {plan.chats.filter(chat => chat.botProfileId === null).length} where it stands aside.</Typography.Text>
          <Typography.Text>{plan.people.length} {plan.people.length === 1 ? 'person' : 'people'} in private chats.</Typography.Text>
        </Space>,
        onOk: () => act('crew.default.apply', { crewId: crew.id, bindingId })
      });
    } catch (failure) { message.error(errorMessage(failure)); }
  };
  const profilesSection = (crew: Crew) => {
    const members = [{ id: crew.employerBindingId, name: nameOf(crew.employer, crew.employerBindingId) },
      ...crew.workers.map(worker => ({ id: worker.bindingId, name: nameOf(worker.binding, worker.bindingId) }))];
    const mode = crew.distribution ?? 'crewOrder';
    const overrides = Object.keys(crew.chatDistribution ?? {}).length;
    return <div className="crew-profiles">
      <Typography.Text strong>Bot Profiles</Typography.Text>
      {!overview?.profilesV2 ? <><br /><Typography.Text type="secondary">Takes effect once Bot Profiles is switched on.</Typography.Text></> : null}
      <Space direction="vertical" className="full-width" size={6}>
        <Typography.Text>When two bots could answer</Typography.Text>
        <Radio.Group value={mode} disabled={busy === 'crew.distribution.set'} onChange={event => void act('crew.distribution.set', { crewId: crew.id, mode: event.target.value })}
          className="crew-distribution" aria-label="How crew bots share a chat">
          {DISTRIBUTIONS.map(option => <Radio key={option.value} value={option.value} className="crew-distribution-option">
            <Typography.Text strong>{option.label}</Typography.Text><br /><Typography.Text type="secondary">{option.help}</Typography.Text>
          </Radio>)}
        </Radio.Group>
        {overrides ? <Typography.Text type="secondary">{overrides} {overrides === 1 ? 'chat has' : 'chats have'} its own choice (set on the chat in Chats).</Typography.Text> : null}
        <Typography.Text>Starting default: {crew.startingDefault
          ? `from ${members.find(member => member.id === crew.startingDefault!.capturedFrom)?.name ?? crew.startingDefault.capturedFrom}, ${when(crew.startingDefault.capturedAt)} (${crew.startingDefault.chats.length} chats, ${crew.startingDefault.people.length} people)`
          : 'none yet'}</Typography.Text>
        <Typography.Text type="secondary">The setup a bot gets when it joins this crew. Each bot's setup is its own afterwards.</Typography.Text>
        <Space wrap>
          <Select size="small" className="crew-select" placeholder="Take the setup of…" value={null} aria-label="Make a bot's setup the starting default"
            options={members.map(member => ({ value: member.id, label: member.name }))}
            onChange={value => void act('crew.default.capture', { crewId: crew.id, fromBindingId: value })} />
          {crew.startingDefault ? crew.workers.map(worker => <Button key={worker.bindingId} size="small" loading={busy === 'crew.default.apply'}
            onClick={() => void previewDefault(crew, worker.bindingId, nameOf(worker.binding, worker.bindingId))}>Apply to {nameOf(worker.binding, worker.bindingId)}</Button>) : null}
        </Space>
        <Typography.Text type="secondary">Plugin data: {crew.sharedData ? `shared by the crew since ${when(crew.sharedData.since)} (for plugins that support it)` : 'each bot keeps its own'}.</Typography.Text>
      </Space>
    </div>;
  };

  // Bot Profiles console (user 12-10): the page shows the crew chosen in the rail; a bot outside every crew gets the
  // ways to start one or join one.
  const allCrews = overview?.crews ?? [];
  const crews = selected ? allCrews.filter(crew => crew.id === selected.crewId) : allCrews;
  const available = (overview?.available ?? []).map(binding => ({ value: binding.id, label: label(binding) }));

  const crewCard = (crew: Crew) => <Card key={crew.id} className="crew-card" title={<Space wrap>{label(crew.employer, crew.employerBindingId)}<Tag color="blue">Employer</Tag></Space>}
    extra={<Tooltip title={crew.workers.length ? 'Remove its workers first.' : undefined}>
      <Button danger icon={<Trash2 size={16} />} aria-label="Remove crew" disabled={Boolean(crew.workers.length)} loading={busy === 'crew.remove'}
        onClick={() => confirmWithReason('crew.remove', { crewId: crew.id }, 'Remove this crew?', 'The crew record is removed; the bots and their communities are unchanged.')} />
    </Tooltip>}>
    <Space direction="vertical" className="full-width" size="middle">
      <BotTags binding={crew.employer} />
      <div>
        <Typography.Text type="secondary">Runs {crew.communities.length} {crew.communities.length === 1 ? 'community' : 'communities'}</Typography.Text>
        <div className="crew-tags">{crew.communities.map(community => <Tag key={community.id}>{community.name}</Tag>)}</div>
      </div>
      {(crew.relay ?? []).map(role => relaySection(crew, role))}
      {profilesSection(crew)}
      <List itemLayout="vertical" dataSource={crew.workers} locale={{ emptyText: 'No workers yet. Add one below.' }}
        renderItem={worker => {
          const readiness = worker.readiness;
          const gaps = readiness.groups.gaps;
          return <List.Item className="crew-worker">
            <Space direction="vertical" className="full-width" size={6}>
              <Space wrap>
                <Typography.Text strong>{label(worker.binding, worker.bindingId)}</Typography.Text>
                <Tag>Worker</Tag>
                {readiness.ready ? <Tag color="green">Ready to take over</Tag> : <Tag color="orange">Not ready</Tag>}
              </Space>
              <BotTags binding={worker.binding} running={readiness.running} standby={worker.duties.includes('standby')} />
              <Typography.Text type="secondary">
                In the employer's groups: member {readiness.groups.member}/{readiness.groups.total} · admin {readiness.groups.admin}/{readiness.groups.total}
                {readiness.groups.unknown ? ` · not checked yet ${readiness.groups.unknown}` : ''}
              </Typography.Text>
              {gaps.length || readiness.configDrift.length ? <Collapse ghost size="small" items={[{ key: 'gaps', label: `What is missing (${gaps.length + (readiness.configDrift.length ? 1 : 0)})`, children:
                <Space direction="vertical" className="full-width">
                  {readiness.configDrift.length ? <Alert type="warning" showIcon message={`Stored settings disagree with its environment: ${readiness.configDrift.join(', ')}`} /> : null}
                  {gaps.map(gap => <Space key={gap.chatId} wrap>{gap.displayName}
                    {gap.state === 'unknown' ? <Tag>Not checked yet</Tag> : !gap.member ? <Tag color="red">Not a member</Tag> : <Tag color="orange">Not admin</Tag>}
                  </Space>)}
                </Space> }]} /> : null}
              <Space direction="vertical" size={4}>
                {(overview?.duties ?? []).map(duty => <Space key={duty} align="start">
                  <Switch size="small" checked={worker.duties.includes(duty)} loading={busy === 'crew.worker.duties'} aria-label={DUTIES[duty]?.title ?? duty}
                    onChange={on => setDuty(crew, worker, duty, on)} />
                  <span><Typography.Text>{DUTIES[duty]?.title ?? duty}</Typography.Text><br /><Typography.Text type="secondary">{DUTIES[duty]?.help}</Typography.Text></span>
                </Space>)}
              </Space>
              <Button danger icon={<Trash2 size={16} />} loading={busy === 'crew.worker.remove'}
                onClick={() => confirmWithReason('crew.worker.remove', { crewId: crew.id, workerBindingId: worker.bindingId },
                  `Remove ${nameOf(worker.binding)} from the crew?`, 'Its own communities and settings are unchanged.')}>Remove from crew</Button>
            </Space>
          </List.Item>;
        }} />
      <Space wrap className="full-width">
        <Select className="crew-select" placeholder="Add a worker bot" options={available} showSearch optionFilterProp="label"
          {...(adding[crew.id] ? { value: adding[crew.id] } : {})} onChange={value => setAdding(current => ({ ...current, [crew.id]: value }))} />
        <Button icon={<Plus size={16} />} disabled={!adding[crew.id]} loading={busy === 'crew.worker.add'}
          onClick={() => void act('crew.worker.add', { crewId: crew.id, workerBindingId: adding[crew.id], duties: ['standby'] })
            .then(() => setAdding(current => ({ ...current, [crew.id]: undefined })))}>Add worker</Button>
      </Space>
    </Space>
  </Card>;

  const takeoverCard = (crew: Crew) => {
    const workerId = takeover[crew.id] ?? crew.workers[0]?.bindingId;
    const worker = crew.workers.find(candidate => candidate.bindingId === workerId);
    const left = crew.communities.length;
    const step = !worker ? 0 : left ? 1 : crew.employer?.sendsLoginCodes ? 2 : 3;
    return <Card key={crew.id} className="crew-card" title={`Take over from ${nameOf(crew.employer)}`}>
      {!crew.workers.length ? <Empty description="This crew has no worker to take over." /> : <Space direction="vertical" className="full-width" size="middle">
        <Select className="crew-select" value={workerId} onChange={value => setTakeover(current => ({ ...current, [crew.id]: value }))}
          options={crew.workers.map(candidate => ({ value: candidate.bindingId, label: label(candidate.binding, candidate.bindingId) }))} aria-label="Worker that takes over" />
        <Steps direction="vertical" size="small" current={step} items={[
          { title: 'Choose the worker', description: worker ? `${nameOf(worker.binding)} · ${worker.readiness.ready ? 'ready' : 'not ready yet: see What is missing on the Crew tab'}` : undefined },
          { title: `Move the communities (${left} left)`, description: left ? <List size="small" dataSource={crew.communities} renderItem={community =>
            <List.Item actions={[<Button key="move" size="small" icon={<ExternalLink size={14} />}
              href={`${CREWS_PATH}?tab=move&runtimeBindingId=${encodeURIComponent(crew.employerBindingId)}&scopeId=${encodeURIComponent(community.id)}&toBindingId=${encodeURIComponent(workerId ?? '')}`}>Move</Button>]}>
              {community.name}</List.Item>} /> : 'Every community now runs on the worker.' },
          { title: 'Platform roles', description: crew.employer?.sendsLoginCodes
            ? worker?.binding?.sendsLoginCodes
              ? <Alert type="info" showIcon message={`${nameOf(worker.binding)} already stands in for the deployment's sign-in codes: the crew relay sends them from it while ${nameOf(crew.employer)} is down.`} />
              : <Alert type="warning" showIcon message={`${nameOf(crew.employer)} sends the deployment's sign-in codes. Move the login-code sender to ${nameOf(worker?.binding)} before stopping it.`} />
            : 'The employer holds no platform role the worker would need.' },
          { title: 'Make it the employer', description: <Tooltip title={left ? 'Move every community first.' : undefined}>
            <Button type="primary" icon={<ArrowRightLeft size={16} />} disabled={!worker || left > 0} loading={busy === 'crew.employer.swap'}
              onClick={() => worker && confirmWithReason('crew.employer.swap', { crewId: crew.id, workerBindingId: worker.bindingId },
                `Make ${nameOf(worker.binding)} the employer?`, `${nameOf(crew.employer)} becomes its standby worker.`)}>Make employer</Button>
          </Tooltip> }
        ]} />
      </Space>}
    </Card>;
  };

  const activityCard = (crew: Crew) => <Card key={crew.id} className="crew-card" title={`${nameOf(crew.employer)}'s crew, last 24 hours`}>
    <Space direction="vertical" className="full-width">
      {crew.activity.workers.length ? crew.activity.workers.map(row => {
        const worker = crew.workers.find(candidate => candidate.bindingId === row.bindingId);
        return <div key={row.bindingId} className="crew-activity">
          <Typography.Text strong>{nameOf(worker?.binding, row.bindingId)}</Typography.Text>
          <Space size="large" wrap>
            <Statistic title="Sent for the employer" value={row.sent} />
            <Statistic title="Waiting" value={row.waiting} />
            <Statistic title="Back with the employer" value={row.backWithEmployer} />
          </Space>
        </div>;
      }) : <Typography.Text type="secondary">No workers.</Typography.Text>}
      <Typography.Text type="secondary">Private messages that missed their deadline and went to the group instead (all bots): {crew.activity.expiredToGroup}</Typography.Text>
    </Space>
  </Card>;

  const setup = <Card title="New crew">
    <Space direction="vertical" className="full-width">
      <Typography.Paragraph type="secondary">
        An employer bot runs the communities; its workers stand by to take over and can share its private messages. A bot belongs to at most one crew.
      </Typography.Paragraph>
      <Space wrap className="full-width">
        <Select className="crew-select" placeholder="Employer bot" options={available} showSearch optionFilterProp="label" {...(employer ? { value: employer } : {})} onChange={setEmployer} />
        <Button type="primary" icon={<Plus size={16} />} disabled={!employer} loading={busy === 'crew.create'}
          onClick={() => void act('crew.create', { employerBindingId: employer }).then(() => setEmployer(undefined))}>Create crew</Button>
      </Space>
    </Space>
  </Card>;

  return <Space direction="vertical" size="large" className="full-width crews-page">
    <Space className="full-width" style={{ justifyContent: 'space-between' }} wrap>
      <Typography.Title level={4} style={{ margin: 0 }}>{crews[0] ? `${nameOf(crews[0].employer, crews[0].employerBindingId)}'s crew` : 'Crew'}</Typography.Title>
      <Button icon={<RefreshCw size={16} />} onClick={() => void load()}>Refresh</Button>
    </Space>
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {overview ? <Alert type={overview.profilesV2 ? 'success' : 'info'} showIcon
      message={overview.profilesV2 ? 'Bot Profiles is on for every bot.' : 'Bot Profiles is off: each bot still uses its settings as one community per entry.'}
      description="With Bot Profiles on, communities and groups own their data, members and roles; each bot picks a profile per chat; private chats get the profiles of the person's groups and communities."
      action={<Button size="small" danger={Boolean(overview.profilesV2)} loading={busy === 'profiles.v2.set'}
        onClick={() => confirmWithReason('profiles.v2.set', { enabled: !overview.profilesV2 },
          overview.profilesV2 ? 'Switch Bot Profiles off?' : 'Switch Bot Profiles on?',
          overview.profilesV2
            ? 'Every bot goes back to one community per settings entry within a minute. Communities, profiles and choices made meanwhile are kept for when it is switched on again.'
            : 'Communities and groups are first brought up to date with today\'s links; every bot follows within a minute.')}>
        {overview.profilesV2 ? 'Switch off' : 'Switch on'}</Button>} /> : null}
    <Tabs activeKey={['coverage', 'takeover', 'move', 'activity'].includes(params.get('tab') ?? '') ? params.get('tab')! : 'crew'}
      onChange={key => { const next = new URLSearchParams(params); next.set('tab', key); setParams(next, { replace: true }); }} items={[
      { key: 'crew', label: 'Crew', children: <Space direction="vertical" size="large" className="full-width">
        {overview && !crews.length ? <Alert type="info" showIcon message={`${selected?.name ?? 'This bot'} works alone: a crew of one.`}
          description={allCrews.length ? 'Make it the employer of a new crew below, or add it as a worker from its employer\'s crew (choose that crew in the rail).' : 'Make it the employer of a new crew below.'} /> : null}
        {crews.map(crewCard)}
        {setup}
      </Space> },
      { key: 'coverage', label: 'Coverage', children: <Space direction="vertical" size="large" className="full-width">
        {crews.length ? crews.map(crew => <CrewCoverage key={crew.id} crewId={crew.id} refreshKey={props.refreshKey}
          gaps={Object.fromEntries(crew.workers.map(worker => [worker.bindingId, worker.readiness.groups.gaps]))} />)
          : selected ? <CrewCoverage crewId={selected.crewId} gaps={{}} refreshKey={props.refreshKey} /> : null}
        <Button type="link" onClick={() => navigate(pagePath(props, 'units', '/crew/communities'))}>Communities &amp; groups of this crew</Button>
      </Space> },
      { key: 'takeover', label: 'Take over', children: <Space direction="vertical" size="large" className="full-width">
        {crews.length ? crews.map(takeoverCard) : <Empty description="Create a crew first." />}
      </Space> },
      // A new account starts its own move: nothing chosen for the previous one carries over.
      { key: 'move', label: 'Move a community', children: <ScopeTransferPage key={props.runtimeContext.selectedRuntimeBindingId} {...props} /> },
      { key: 'activity', label: 'Activity', children: <Space direction="vertical" size="large" className="full-width">
        {crews.length ? crews.map(activityCard) : <Empty description="No crews yet." />}
      </Space> }
    ]} />
  </Space>;
}

import type { ReactElement } from 'react';
import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, App, Button, Drawer, Form, Input, InputNumber, Popconfirm, Tabs, Typography } from '@m3/ui';
import { Activity, Bell, MessageSquare, Pencil, RefreshCw, Server, Smartphone, Unplug } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { AsyncBoundary } from '../../components/AsyncState';
import {
  EmptyState, EntityRow, FactList, MetricGrid, MetricTile, RowIcon, Section, StatusLabel, Toolbar, formatWhen, toneForSeverity
} from '../../components/modern';
import {
  EVENT_NAMES, HOLDER_NAMES, isDovecoteStatusView, lifecycleState, modemTone, money, profileTitle, retentionState, signalText,
  DOVECOTE_API, type DovecoteProfileView, type DovecoteStatusView
} from './dovecoteModel';

/**
 * The bots' numbers in Dovecote, the phone-number platform: what each one is for and what keeps it alive by its
 * carrier's rules, and the SMS, calls and warnings of the last days. The console owns these numbers there; adding
 * numbers, carrier rules, USSD and deletes are Dovecote's admin's, on the host.
 */
export function DovecotePage(props: RoutedPageProps): ReactElement {
  const state = useOptionalPageData<unknown>(props.page.apiPath ?? `${DOVECOTE_API}/status`, props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={state}>
    {(data) => isDovecoteStatusView(data) && data.available
      ? <DovecoteContent status={data} reload={state.reload} accountsPath={props.manifest.modules.flatMap(module => module.pages).find(page => page.accountNavigation)?.path} />
      : <div className="m-page dovecote-page">
        <EmptyState icon={<Smartphone size={22} />} title="This install has no Dovecote"
          description="Dovecote, the phone-number platform, reads WhatsApp's codes from the bots' SIMs and keeps prepaid numbers alive. Without it, WhatsApp's codes are entered by hand when a number registers." />
      </div>}
  </AsyncBoundary>;
}

export function AccountTelephony(props: { accountId: string | null; number: string | null; refreshKey: number; onAuthLost: () => void }): ReactElement {
  const state = useOptionalPageData<unknown>(`${DOVECOTE_API}/status`, props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={state}>{data => {
    const status = isDovecoteStatusView(data) ? data : null;
    const profile = status?.profiles?.find(entry => entry.account?.whatsAppAccountId === props.accountId && props.accountId !== null);
    return <Section title={props.number ?? 'Phone number'}>
      {!status || (status.available && (status.problem || status.reachable === false || !status.profiles)) ? <Alert type="warning" message="Dovecote inventory unavailable" description={status?.problem} />
        : profile && status ? <><ProfileDetails profile={profile} status={status} reload={state.reload} /><ProfileNotes profile={profile} /></>
        : <Typography.Text type="secondary">This number is managed outside Dovecote.</Typography.Text>}
    </Section>;
  }}</AsyncBoundary>;
}

function DovecoteContent(props: { status: DovecoteStatusView; reload: () => void; accountsPath: string | undefined }): ReactElement {
  const { status } = props;
  const hello = status.hello;
  const profiles = status.profiles ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  const selected = profiles.find((profile) => profile.id === editing) ?? null;
  if (!status.reachable) {
    return <div className="m-page dovecote-page">
      <Alert type="error" showIcon message="Dovecote does not answer" description={status.problem} />
      <Button icon={<RefreshCw size={15} />} onClick={props.reload}>Retry number inventory</Button>
    </div>;
  }
  const atRisk = profiles.filter((profile) => profile.retention.state === 'failed' || profile.retention.state === 'due').length;
  return <div className="m-page dovecote-page">
    <Toolbar
      start={<>
        <StatusLabel tone={hello?.busy ? 'info' : 'ok'}>{hello?.holder ? HOLDER_NAMES[hello.holder] : 'Idle'}</StatusLabel>
        <Typography.Text type="secondary">Updated {formatWhen(new Date())}</Typography.Text>
      </>}
      end={<Button icon={<RefreshCw size={15} />} onClick={props.reload} aria-label="Refresh" />}
    />
    {status.problem ? <Alert type="error" showIcon message={status.problem} /> : null}
    <MetricGrid label="Dovecote summary">
      <MetricTile icon={<Smartphone size={15} />} label="Modem" value={hello?.modem.present ? hello.modem.model ?? 'Connected' : 'Missing'}
        detail={hello?.modem.network?.signal != null ? `Signal ${hello.modem.network.signal}%` : undefined} tone={modemTone(hello)} />
      <MetricTile icon={<Activity size={15} />} label="Network" value={signalText(hello)} tone={modemTone(hello)} />
      <MetricTile icon={<Server size={15} />} label="This console's numbers" value={`${profiles.length}`}
        detail={hello?.card.present ? undefined : 'The eSIM card does not answer'}
        tone={hello?.card.present ? 'ok' : 'critical'} />
      <MetricTile icon={<Bell size={15} />} label="At risk" value={atRisk ? `${atRisk} ${atRisk === 1 ? 'number' : 'numbers'}` : 'None'}
        tone={atRisk ? 'warning' : 'ok'} />
    </MetricGrid>
    <Tabs items={[
      { key: 'numbers', label: 'Numbers', children: <ProfilesSection status={status} onEdit={setEditing} /> },
      { key: 'activity', label: 'SMS, calls and warnings', children: <ActivitySection status={status} /> }
    ]} />
    <Section title="Modem details">
      <FactList facts={[
        { label: 'Model', value: hello?.modem.model ?? null },
        { label: 'Firmware', value: hello?.modem.firmware ?? null, technical: true },
        { label: 'Dovecote revision', value: hello?.revision ?? null, technical: true }
      ]} />
    </Section>
    <ProfileDrawer profile={selected} status={status} onClose={() => setEditing(null)} reload={props.reload} accountsPath={props.accountsPath} />
  </div>;
}

// ---- Numbers ------------------------------------------------------------------------------------

function ProfilesSection(props: { status: DovecoteStatusView; onEdit: (id: string) => void }): ReactElement {
  const profiles = props.status.profiles ?? [];
  const carriers = new Map((props.status.carriers ?? []).map((carrier) => [carrier.id, carrier.rule.name]));
  return <Section title="This console's numbers"
    description="The numbers Dovecote gave this console. One number is active on the modem at a time: it receives its SMS while active, and queued SMS arrive at its next visit.">
    <Alert type="info" showIcon className="dovecote-admin-note" message="Dovecote's admin manages the card"
      description={<>Adding numbers, giving them to this console, carrier rules, USSD, deletes and moving a number to a phone are done
        on the host with <Typography.Text code>dovecote</Typography.Text>, for example <Typography.Text code>dovecote set +351… --owner wabp</Typography.Text>.</>} />
    {profiles.length ? <div className="m-list">
      {profiles.map((profile) => {
        const state = retentionState(profile);
        const lifecycle = lifecycleState(profile);
        const subtitle = [
          profile.account ? profile.phoneNumber : null,
          profile.account && profile.label ? profile.label : null,
          profile.carrier ? carriers.get(profile.carrier) ?? profile.carrier : 'No carrier rule',
          profile.balance ? `Balance ${money(profile.balance.amount)}` : null,
          profile.retention.dueAt && profile.retention.state !== 'not-configured' ? `Next activity ${formatWhen(profile.retention.dueAt)}` : null,
          profile.enabled ? 'Active now' : null
        ].filter(Boolean).join(' · ');
        return <EntityRow key={profile.id}
          leading={<RowIcon tone={state.tone}><Smartphone size={16} /></RowIcon>}
          title={profileTitle(profile)}
          subtitle={subtitle}
          meta={<>
            {lifecycle ? <StatusLabel tone={lifecycle.tone}>{lifecycle.text}</StatusLabel> : null}
            <StatusLabel tone={state.tone}>{state.text}</StatusLabel>
          </>}
          onClick={() => props.onEdit(profile.id)}
          ariaLabel={`Manage ${profileTitle(profile)}`}
          trailing={<Button size="small" icon={<Pencil size={14} />} onClick={() => props.onEdit(profile.id)} aria-label={`Manage ${profileTitle(profile)}`}>Manage</Button>}
        />;
      })}
    </div> : <EmptyState compact icon={<Smartphone size={22} />} title="No numbers yet"
      description="Dovecote's admin gives this console its numbers; they appear here once given." />}
  </Section>;
}

function ProfileDrawer(props: { profile: DovecoteProfileView | null; status: DovecoteStatusView; onClose: () => void; reload: () => void; accountsPath: string | undefined }): ReactElement {
  const { profile } = props;
  return <Drawer open={Boolean(profile)} onClose={props.onClose} width={560} destroyOnHidden
    title={profile ? profileTitle(profile) : ''}>
    {profile ? <>
      <ProfileDetails profile={profile} status={props.status} reload={props.reload} />
      {props.accountsPath && (profile.account
        ? <Link to={props.accountsPath + '?' + new URLSearchParams({ account: profile.account.whatsAppAccountId, tab: 'primary' })}>Open primary device</Link>
        : profile.number && profile.lifecycle === 'active' && profile.onCard && <Link to={props.accountsPath + '?' + new URLSearchParams({ connect: profile.id })}>Connect this number</Link>)}
      <Typography.Title level={5}>This console's notes</Typography.Title>
      <ProfileNotes profile={profile} />
    </> : null}
  </Drawer>;
}

function ProfileDetails(props: { profile: DovecoteProfileView; status: DovecoteStatusView; reload: () => void }): ReactElement {
  const { message } = App.useApp();
  const { profile } = props;
  const [reporting, setReporting] = useState(false);
  const report = async () => {
    setReporting(true);
    try {
      await api(`${DOVECOTE_API}/profiles/${encodeURIComponent(profile.id)}/activity`, { method: 'POST' });
      message.success('Reported: Dovecote counts it as the number\'s activity.');
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setReporting(false);
    }
  };
  const retention = profile.retention;
  const lifecycle = lifecycleState(profile);
  const carrier = profile.carrier ? (props.status.carriers ?? []).find((rule) => rule.id === profile.carrier) : undefined;
  return <>
    {retention.detail ? <Alert type={retention.state === 'failed' ? 'error' : 'info'} showIcon message={retention.detail} /> : null}
    <FactList facts={[
      { label: 'Number', value: profile.phoneNumber },
      { label: 'WhatsApp account', value: profile.account?.displayName ?? (profile.account ? 'An account of this console' : null) },
      { label: 'Where it is', value: lifecycle?.text ?? 'On the card' },
      { label: 'Carrier rule', value: carrier ? `${carrier.rule.name}${carrier.rule.status === 'unconfirmed' ? ' (unconfirmed)' : ''}` : profile.carrier },
      { label: 'Operator', value: profile.serviceProvider },
      { label: 'Balance', value: profile.balance ? `${money(profile.balance.amount)} (read ${formatWhen(profile.balance.readAt)})` : null },
      { label: 'Valid until', value: profile.validUntil },
      { label: 'Last activity that counted', value: profile.lastQualifyingAt
        ? `${profile.lastQualifyingEvent ? EVENT_NAMES[profile.lastQualifyingEvent] : 'Activity'}, ${formatWhen(profile.lastQualifyingAt)}` : 'None seen yet' },
      { label: 'Next activity', value: retention.dueAt ? formatWhen(retention.dueAt) : null },
      { label: 'Carrier window ends', value: retention.windowEndsAt ? formatWhen(retention.windowEndsAt) : null },
      { label: 'Next visit', value: retention.nextVisitAt ? formatWhen(retention.nextVisitAt) : null },
      { label: 'SMS last collected', value: profile.lastCollectedAt ? formatWhen(profile.lastCollectedAt) : null },
      { label: 'Last on its network', value: profile.lastAttachAt ? formatWhen(profile.lastAttachAt) : null },
      { label: 'ICCID ends in', value: profile.iccidTail },
      { label: 'Profile id', value: profile.id, technical: true, copy: profile.id }
    ]} />
    {profile.lifecycle === 'out' ? <div className="dovecote-actions">
      <Popconfirm title="Report that this number was used in its phone?"
        description="Only once the phone made the call or sent the SMS its carrier counts: Dovecote then treats it as the number's activity."
        okText="Report" onConfirm={() => void report()}>
        <Button icon={<Smartphone size={15} />} loading={reporting}>Report activity in its phone</Button>
      </Popconfirm>
    </div> : null}
  </>;
}

interface NotesState { label: string; note: string; collectEveryHours: number | null }

/** What the number is for, a note, and how often Dovecote collects its SMS: each saves when its field is left. */
function ProfileNotes(props: { profile: DovecoteProfileView }): ReactElement {
  const { message } = App.useApp();
  const { profile } = props;
  const initial: NotesState = { label: profile.label ?? '', note: profile.note ?? '', collectEveryHours: profile.collectEveryHours };
  const [values, setValues] = useState<NotesState>(initial);
  const saved = useRef<NotesState>(initial);
  const save = async (field: keyof NotesState) => {
    const value = typeof values[field] === 'string' ? (values[field] as string).trim() || null : values[field];
    const before = typeof saved.current[field] === 'string' ? (saved.current[field] as string).trim() || null : saved.current[field];
    if (value === before) return;
    try {
      await api(`${DOVECOTE_API}/profiles/${encodeURIComponent(profile.id)}`, { method: 'PATCH', bodyJson: { [field]: value } });
      saved.current = { ...saved.current, [field]: values[field] };
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return <Form layout="vertical">
    <Form.Item label="What it is for" extra="Shown on this page and in notifications when no WhatsApp account uses the number.">
      <Input maxLength={80} value={values.label} onChange={(event) => setValues({ ...values, label: event.target.value })} onBlur={() => void save('label')} />
    </Form.Item>
    <Form.Item label="Note">
      <Input.TextArea rows={3} maxLength={500} value={values.note} onChange={(event) => setValues({ ...values, note: event.target.value })} onBlur={() => void save('note')} />
    </Form.Item>
    <Form.Item label="Collect its SMS every (hours)"
      extra="Dovecote makes the number active this often to pick up SMS its network holds while another number is active. Blank: only at its visits.">
      <InputNumber min={1} max={168} value={values.collectEveryHours} onChange={(value) => setValues({ ...values, collectEveryHours: typeof value === 'number' ? value : null })}
        onBlur={() => void save('collectEveryHours')} />
    </Form.Item>
  </Form>;
}

// ---- Activity -----------------------------------------------------------------------------------

function ActivitySection(props: { status: DovecoteStatusView }): ReactElement {
  const names = new Map((props.status.profiles ?? []).map((profile) => [profile.id, profileTitle(profile)]));
  const name = (id: string | null) => (id ? names.get(id) ?? 'A number no longer here' : 'Unknown number');
  const events = props.status.events ?? [];
  const messages = props.status.messages ?? [];
  const calls = props.status.calls ?? [];
  return <>
    <Section title="Warnings" description="Warnings and alerts also reach the notification bell (Numbers and SIM card).">
      {events.length ? <div className="m-list">{events.map((event) => <EntityRow key={event.seq}
        leading={<RowIcon tone={toneForSeverity(event.severity)}><Bell size={16} /></RowIcon>}
        title={event.message} subtitle={`${event.profileId ? name(event.profileId) : 'Modem'} · ${formatWhen(event.at)}`} />)}</div>
        : <EmptyState compact title="No warnings" />}
    </Section>
    <Section title="SMS received" description="Codes are masked. Kept for 30 days.">
      {messages.length ? <div className="m-list">{messages.map((sms) => <EntityRow key={sms.id}
        leading={<RowIcon tone={sms.kind === 'code' ? 'info' : 'neutral'}><MessageSquare size={16} /></RowIcon>}
        title={sms.body} subtitle={`${sms.sender} → ${name(sms.profileId)} · ${formatWhen(sms.receivedAt)}`} />)}</div>
        : <EmptyState compact title="No SMS yet" />}
    </Section>
    <Section title="Calls">
      {calls.length ? <div className="m-list">{calls.map((call) => <EntityRow key={call.id}
        leading={<RowIcon tone={call.result === 'connected' ? 'ok' : call.result === 'missed' ? 'warning' : 'neutral'}><Smartphone size={16} /></RowIcon>}
        title={`${call.direction === 'out' ? 'To' : 'From'} ${call.peer ?? 'a hidden number'}`}
        subtitle={`${name(call.profileId)} · ${call.result}${call.connectedSeconds ? `, ${call.connectedSeconds} s` : ''} · ${formatWhen(call.startedAt)}`} />)}</div>
        : <EmptyState compact title="No calls yet" />}
    </Section>
  </>;
}

import {
  Field, useFeedback, Alert, Button, DrawerPanel, Form, Input, InputNumber, ConfirmAction, Space, BodyText, Heading,
  TextArea, SearchField,
} from "#ui";

import { ActionIcon } from '../../components/ActionIcon';
import type { ReactElement } from 'react';
import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { Bell, MessageSquare, Smartphone } from "../../components/ActionSymbols";
import { ChevronRight } from "#ui/icons";
import { api, errorMessage } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import type { Forecast } from '../primaryDevice/PlacementForecast';
import { PageViewSelector } from '../../components/PageViewSelector';
import { PageActions } from '../../components/PageActions';
import { AsyncBoundary } from '../../components/AsyncState';
import {
  EmptyState, EntityRow, FactList, RowIcon, Section, StatusLabel, formatWhen, toneForSeverity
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
  const pool = props.manifest.modules.flatMap(module => module.pages).find(page => page.renderer === 'primaryDevice' && !page.navHidden);
  const inventory = useOptionalPageData<{ preview?: Forecast | null }>(pool ? '/api/v1/primary-device/inventory' : null,
    props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={state}>
    {(data) => isDovecoteStatusView(data) && data.available
      ? <>{pool && inventory.data?.preview?.activity?.kind === 'step' && <Alert tone="info" withIcon
          title={inventory.data.preview.activity.text} action={<Link to={pool.path}>View Progress</Link>} />}
        <DovecoteContent status={data} reload={state.reload} accountsPath={props.manifest.modules.flatMap(module => module.pages).find(page => page.accountNavigation)?.path} /></>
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
    return <Section boxed title={props.number ?? 'Phone number'}>
      {!status || (status.available && (status.problem || status.reachable === false || !status.profiles)) ? <Alert tone="warning" title="Dovecote inventory unavailable" detail={status?.problem} />
        : profile && status ? <><ProfileDetails profile={profile} status={status} reload={state.reload} /><ProfileNotes profile={profile} /></>
        : <BodyText type="secondary">This number is managed outside Dovecote.</BodyText>}
    </Section>;
  }}</AsyncBoundary>;
}

function DovecoteContent(props: { status: DovecoteStatusView; reload: () => void; accountsPath: string | undefined }): ReactElement {
  const { status } = props;
  const hello = status.hello;
  const profiles = status.profiles ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  const [view, setView] = useState('numbers');
  const selected = profiles.find((profile) => profile.id === editing) ?? null;
  if (!status.reachable) {
    return <div className="m-page dovecote-page">
      <Alert tone="error" withIcon title="Dovecote does not answer" detail={status.problem} />
      <Button icon={<ActionIcon name="refresh" />} onClick={props.reload}>Retry number inventory</Button>
    </div>;
  }
  const signal = hello?.modem.network?.signal;
  return <div className="m-page dovecote-page">
    <PageActions secondary={[{ id: 'refresh', label: 'Refresh', icon: <ActionIcon name="refresh" />, run: props.reload }]} />
    <Space wrap>
        <StatusLabel tone={modemTone(hello)}>{hello?.modem.present ? signalText(hello) : 'Modem missing'}</StatusLabel>
        {signal != null ? <BodyText type="secondary">Signal {signal}%</BodyText> : null}
        {hello?.holder ? <BodyText>{HOLDER_NAMES[hello.holder]}</BodyText> : null}
    </Space>
    {status.problem ? <Alert tone="error" withIcon title={status.problem} /> : null}
    {hello && !hello.card.present ? <Alert tone="warning" withIcon title="The eSIM card does not answer" /> : null}
    <PageViewSelector label="Dovecote page" value={view} onChange={setView}
      options={[{ value: 'numbers', label: 'Numbers' }, { value: 'activity', label: 'Activity' }]} />
    {view === 'numbers' ? <ProfilesSection status={status} onEdit={setEditing} /> : <ActivitySection status={status} />}
    <Section title="Modem details" flush>
      <FactList facts={[
        { label: 'Model', value: hello?.modem.model ?? null, technical: true },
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
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const visible = profiles.filter(profile => [
    profileTitle(profile), profile.account?.displayName, profile.account?.whatsAppAccountId, profile.phoneNumber, profile.number, profile.label, profile.nickname, profile.iccidTail, profile.id
  ].some(value => value?.toLowerCase().includes(term)));
  const groups = ['Needs Attention', 'Available', 'Assigned', 'Inactive'].map(title => ({
    title, profiles: visible.filter(profile => numberGroup(profile) === title)
  }));
  return <div className="m-sections">
    {profiles.length > 1 ? <SearchField allowClear aria-label="Find a phone number"
      placeholder="Find a phone number or account" value={query} onChange={event => setQuery(event.target.value)} /> : null}
    {groups.filter(group => group.profiles.length).map(group => <Section key={group.title} title={group.title} flush>
      <NumberList profiles={group.profiles} onEdit={props.onEdit} />
    </Section>)}
    {!visible.length ? <EmptyState compact icon={<Smartphone size={22} />} title={term ? 'No matching numbers' : 'No numbers yet'}
      description={term ? undefined : "Numbers appear here when Dovecote's admin assigns them to this console."} /> : null}
    <FactList technicalTitle="How numbers are managed" facts={[
      { label: 'SMS delivery', value: 'One number is active on the modem at a time. Queued SMS arrive on the number’s next visit.', technical: true },
      { label: 'Administration', value: 'Dovecote’s admin manages number assignments, carrier rules, USSD, deletion and moving a number to a phone.', technical: true }
    ]} />
  </div>;
}

function numberGroup(profile: DovecoteProfileView) {
  if (needsAttention(profile)) return 'Needs Attention';
  if (profile.lifecycle !== 'active' || !profile.onCard || !profile.number) return 'Inactive';
  return profile.account ? 'Assigned' : 'Available';
}

function needsAttention(profile: DovecoteProfileView): boolean {
  const retention = retentionState(profile);
  return profile.lifecycle !== 'discarded' &&
    (retention.tone === 'critical' || retention.tone === 'warning' || lifecycleState(profile)?.tone === 'warning');
}

function NumberList(props: { profiles: DovecoteProfileView[]; onEdit: (id: string) => void }): ReactElement {
  return <div className="m-list dovecote-number-list">
    {props.profiles.map(profile => {
      const title = profileTitle(profile);
      const retention = retentionState(profile);
      const lifecycle = lifecycleState(profile);
      const attention = needsAttention(profile);
      const phone = profile.phoneNumber ?? profile.number;
      const tone = retention.tone === 'critical' ? 'critical' : attention ? 'warning' : 'neutral';
      const subtitle = [
        phone !== title ? phone : null,
        profile.account?.displayName !== title ? profile.account?.displayName : null,
        attention && retention.tone !== 'ok' && retention.tone !== 'neutral' ? retention.text : null,
        lifecycle?.text ?? (profile.enabled ? 'Active on the modem' : null)
      ].filter(Boolean).join(' · ');
      return <EntityRow key={profile.id} title={title} subtitle={subtitle}
        leading={<RowIcon tone={tone}><Smartphone size={16} aria-hidden="true" /></RowIcon>}
        onClick={() => props.onEdit(profile.id)}
        trailing={<ChevronRight size={16} aria-hidden="true" />} />;
    })}
  </div>;
}

function ProfileDrawer(props: { profile: DovecoteProfileView | null; status: DovecoteStatusView; onClose: () => void; reload: () => void; accountsPath: string | undefined }): ReactElement {
  const { profile } = props;
  return <DrawerPanel open={Boolean(profile)} onDismiss={props.onClose} width={560} unmountOnClose
    title={profile ? profileTitle(profile) : ''}>
    {profile ? <>
      {props.accountsPath && (profile.account
        ? <Link to={props.accountsPath + '?' + new URLSearchParams({ account: profile.account.whatsAppAccountId, tab: 'primary' })}>Open primary device</Link>
        : profile.number && profile.lifecycle === 'active' && profile.onCard && <Link to={props.accountsPath + '?' + new URLSearchParams({ connect: profile.id })}>Connect this number</Link>)}
      <ProfileDetails profile={profile} status={props.status} reload={props.reload} />
      <Heading level={5}>This console's notes</Heading>
      <ProfileNotes profile={profile} />
    </> : null}
  </DrawerPanel>;
}

function ProfileDetails(props: { profile: DovecoteProfileView; status: DovecoteStatusView; reload: () => void }): ReactElement {
  const { toast } = useFeedback();
  const { profile } = props;
  const [reporting, setReporting] = useState(false);
  const report = async () => {
    setReporting(true);
    try {
      await api(`${DOVECOTE_API}/profiles/${encodeURIComponent(profile.id)}/activity`, { method: 'POST' });
      toast.success('Reported: Dovecote counts it as the number\'s activity.');
      props.reload();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setReporting(false);
    }
  };
  const retention = profile.retention;
  const lifecycle = lifecycleState(profile);
  const carrier = profile.carrier ? (props.status.carriers ?? []).find((rule) => rule.id === profile.carrier) : undefined;
  const state = retentionState(profile);
  const phone = profile.phoneNumber ?? profile.number;
  return <>
    <p>{[
      phone !== profileTitle(profile) ? phone : null,
      lifecycle?.text ?? (profile.enabled ? 'Active on the modem' : 'On the eSIM card'),
      profile.account ? null : 'No WhatsApp account'
    ].filter(Boolean).join(' · ')}</p>
    <p><StatusLabel tone={state.tone}>{state.text}</StatusLabel>
      {retention.dueAt ? <> · Next activity {formatWhen(retention.dueAt)}</> : null}
      {profile.validUntil ? <> · Valid until {profile.validUntil}</> : null}
    </p>
    {retention.detail ? <Alert tone={retention.state === 'failed' ? 'error' : 'info'} withIcon title={retention.detail} /> : null}
    {profile.lifecycle === 'out' ? <div className="dovecote-actions">
      <ConfirmAction confirm={{ label: "Report", onPress: () => void report() }} title="Report that this number was used in its phone?"
        detail="Only once the phone made the call or sent the SMS its carrier counts: Dovecote then treats it as the number's activity.">
        <Button icon={<Smartphone size={15} />} busy={reporting}>Report activity in its phone</Button>
      </ConfirmAction>
    </div> : null}
    <FactList technicalTitle="Carrier and SIM details" facts={[
      { label: 'WhatsApp account', value: profile.account?.displayName ?? (profile.account ? 'An account of this console' : null) },
      { label: 'Carrier rule', value: carrier ? `${carrier.rule.name}${carrier.rule.status === 'unconfirmed' ? ' (unconfirmed)' : ''}` : profile.carrier ?? 'No carrier rule' },
      { label: 'Operator', value: profile.serviceProvider },
      { label: 'Balance', value: profile.balance ? `${money(profile.balance.amount)} (read ${formatWhen(profile.balance.readAt)})` : null },
      { label: 'Last activity that counted', value: profile.lastQualifyingAt
        ? `${profile.lastQualifyingEvent ? EVENT_NAMES[profile.lastQualifyingEvent] : 'Activity'}, ${formatWhen(profile.lastQualifyingAt)}` : 'None seen yet' },
      { label: 'Carrier window ends', value: retention.windowEndsAt ? formatWhen(retention.windowEndsAt) : null },
      { label: 'Next visit', value: retention.nextVisitAt ? formatWhen(retention.nextVisitAt) : null },
      { label: 'SMS last collected', value: profile.lastCollectedAt ? formatWhen(profile.lastCollectedAt) : null },
      { label: 'Last on its network', value: profile.lastAttachAt ? formatWhen(profile.lastAttachAt) : null },
      { label: 'ICCID ends in', value: profile.iccidTail },
      { label: 'Profile id', value: profile.id, copy: profile.id }
    ].map(fact => ({ ...fact, technical: true }))} />
  </>;
}

interface NotesState { label: string; note: string; collectEveryHours: number | null }

/** What the number is for, a note, and how often Dovecote collects its SMS: each saves when its field is left. */
function ProfileNotes(props: { profile: DovecoteProfileView }): ReactElement {
  const { toast } = useFeedback();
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
      toast.error(errorMessage(error));
    }
  };
  return <Form layout="vertical">
    <Field label="What it is for" description="Shown on this page and in notifications when no WhatsApp account uses the number.">
      <Input maxLength={80} value={values.label} onChange={(event) => setValues({ ...values, label: event.target.value })} onBlur={() => void save('label')} />
    </Field>
    <Field label="Note">
      <TextArea rows={3} maxLength={500} value={values.note} onChange={(event) => setValues({ ...values, note: event.target.value })} onBlur={() => void save('note')} />
    </Field>
    <Field label="Collect its SMS every (hours)"
      description="Dovecote makes the number active this often to pick up SMS its network holds while another number is active. Blank: only at its visits.">
      <InputNumber min={1} max={168} value={values.collectEveryHours} onChange={(value) => setValues({ ...values, collectEveryHours: typeof value === 'number' ? value : null })}
        onBlur={() => void save('collectEveryHours')} />
    </Field>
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

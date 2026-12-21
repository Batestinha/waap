import { useBreakpoint, useFeedback, Alert, Button, ConfirmAction, Space, BodyText, BodyParagraph } from "#ui";
import { ActionIcon } from '../../components/ActionIcon';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';

import { useNavigate, useSearchParams } from 'react-router-dom';
import { PageViewSelector } from '../../components/PageViewSelector';
import { ForecastMessage, poolForecast } from './PlacementForecast';
import { ExitsSection } from './ExitsSection';
import { ArrowRight, Globe, Lock, ScanLine, Smartphone, Unplug } from "../../components/ActionSymbols";
import { ChevronRight, Plus } from "#ui/icons";
import { api, errorMessage } from '../../api/client';
import { useAccountContext } from '../../app/AccountContext';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { PageActions } from '../../components/PageActions';
import { AsyncBoundary } from '../../components/AsyncState';
import { AccountAvatar } from '../../components/AccountAvatar';
import {
  EmptyState, EntityRow, FactList, Section, StatusLabel, formatWhen
} from '../../components/modern';
import { OnboardingJobPanel } from '../sessions/PrimaryDeviceConnect';
import { PlacementSection } from './PlacementSection';
import {
  activityTone, androidUserLabel, appIdentityText, appName, appVersions, finished, isDeviceStatusView, PRIMARY_DEVICE_API, slotState,
  type CapacityUserView, type DeviceStatusView, type PlacementView, type OnboardingView, type SlotView
} from './primaryDeviceModel';

/**
 * The accounts' primary device: whether it runs and what it does now, which account each WhatsApp app on each
 * Android user holds, and the connects and moves it ran. Connecting an account stays under Connect account.
 */
export function PrimaryDevicePage(props: RoutedPageProps): ReactElement {
  const state = useOptionalPageData<unknown>(props.page.apiPath ?? `${PRIMARY_DEVICE_API}/status`, props.refreshKey, props.onAuthLost);
  const busy = isDeviceStatusView(state.data) && Boolean(state.data.job || state.data.workspaceLink || state.data.check?.state === 'checking');
  const reload = state.reload;
  useEffect(() => {
    // The page's own refresh is slow; follow a running step closely.
    if (!busy) return undefined;
    const timer = window.setInterval(reload, 3000);
    return () => window.clearInterval(timer);
  }, [busy, reload]);
  return <AsyncBoundary state={state}>
    {(data) => isDeviceStatusView(data) && data.available
      ? <PrimaryDeviceContent status={data} reload={state.reload}
          views={props.page.rendererOptions?.views as PoolView[] | undefined} />
      : <div className="m-page primary-device-page">
        <EmptyState icon={<Smartphone size={22} />} title="This install has no primary device"
          description="Accounts link from Connect account with a QR code or a pairing code, scanned or typed on the device that holds each account." />
      </div>}
  </AsyncBoundary>;
}

type PoolView = { value: string; label: string };
function PrimaryDeviceContent(props: { status: DeviceStatusView; reload: () => void; views: PoolView[] | undefined }): ReactElement {
  // Leave room for the open sidebar, operator menu and account actions beside all four views.
  const wideHeader = useBreakpoint().xl;
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const accounts = useAccountContext().settingsPage;
  const { placement } = props.status;
  const options = (props.views ?? []).filter(option =>
    (option.value !== 'placement' || placement) && (option.value !== 'exits' || placement?.exits));
  const view = options.find(option => option.value === params.get('view'))?.value ?? 'overview';
  const select = (value: string) => setParams(value === 'overview' ? {} : { view: value });
  const selected = params.get('slot');
  useEffect(() => {
    if (!selected || view !== 'overview') return;
    const target = document.getElementById('pool-' + selected);
    target?.scrollIntoView({ block: 'center' });
    target?.querySelector<HTMLElement>('button, a')?.focus({ preventScroll: true });
  }, [selected, view]);
  const { status } = props;
  const device = status.device;
  const slots = status.slots ?? [];
  const runningUsers = device?.androidUsers.filter((user) => user.running).length ?? 0;
  const deviceState = !device ? 'Device status unknown' : !device.reachable ? 'Device offline' : device.booted ? 'Device running' : 'Device starting';
  return <div className="m-page primary-device-page">
    <PageViewSelector switcher={Boolean(wideHeader)} label="Device Pool" options={options} value={view} onChange={select} />
    <PageActions primary={accounts ? { id: 'connect-account', label: accounts.accountNavigation?.connectLabel ?? 'Connect Account',
      icon: <Plus size={18} />, run: () => navigate(accounts.path + '?connect=external') } : undefined} secondary={[{ id: 'refresh', label: 'Refresh status', icon: <ActionIcon name="refresh" />, run: props.reload }]} />
    <Space wrap>
        <StatusLabel tone={!device || !device.reachable ? 'critical' : device.booted ? activityTone(status.activity?.kind ?? 'idle') : 'warning'}>
          {deviceState}
        </StatusLabel>
        {status.activity?.text && status.activity.kind !== 'idle' ? <BodyText>{status.activity.text}</BodyText> : null}
        {device ? <BodyText type="secondary">{runningUsers} of {device.androidUsers.length} Android users running</BodyText> : null}
    </Space>
    {status.problem ? <Alert tone="error" withIcon title={status.problem} /> : null}
    <RunningJob status={status} reload={props.reload} />
    {view === 'overview' && <>
      {placement && device?.reachable && device.booted && <div className="pool-forecast">
        <ForecastMessage forecast={{ ...poolForecast(placement), activity: status.activity }} />
        {options.some(option => option.value === 'placement') && <Button variant="text" onClick={() => select('placement')}>Placement Rules</Button>}
      </div>}
      <SlotsSection status={status} slots={slots} selected={selected} reload={props.reload} />
    </>}
    {placement && <div hidden={view !== 'placement'}>
      <div className="m-sections pool-policy"><PlacementSection placement={placement} reload={props.reload} /></div>
    </div>}
    {view === 'exits' && placement?.exits && <ExitsSection exits={placement.exits} users={placement.users} reload={props.reload} />}
    {view === 'activity' && <>
    {status.check && <Section title="Device Scan" flush><div className="m-list">
      <EntityRow title={status.check.state === 'checking' ? 'Scanning accounts' : status.check.state === 'done' ? 'Scan complete' : 'Scan failed'}
        subtitle={status.check.error ?? formatWhen(status.check.finishedAt ?? status.check.startedAt)} />
    </div></Section>}
    <RecentJobs jobs={(status.recent ?? []).filter((job) => job.id !== status.job?.id)} />
    <Section title="Device details" flush>
      <FactList facts={[
        ...appVersions(status).map(version => ({ ...version, technical: true })),
        { label: 'Android users', value: device?.androidUsers.map((user) => `${androidUserLabel(user.id, user.label)}${user.running ? '' : ' (stopped)'}`).join(', ') || null, technical: true },
        { label: 'Primary display', value: status.viewport
          ? status.viewport.available ? `${status.viewport.width} × ${status.viewport.height}${status.viewport.resizable ? ', follows the viewer\'s size' : ''}${status.viewport.input ? '' : ', view only'}` : 'Not available'
          : 'Not offered by this device', technical: true },
        { label: 'Service revision', value: status.revision ?? null, technical: true }
      ]} />
    </Section>
    </>}
  </div>;
}

function RunningJob(props: { status: DeviceStatusView; reload: () => void }): ReactElement | null {
  const [job, setJob] = useState<OnboardingView | null>(props.status.job ?? null);
  useEffect(() => {
    if (props.status.job && props.status.job.id !== job?.id) setJob(props.status.job);
  }, [props.status.job, job?.id]);
  if (!job) return null;
  return <Section title={job.moveTo ? `Moving ${job.displayName}` : `Connecting ${job.displayName}`}
    description="The primary device does one thing at a time: other steps wait until this one ends.">
    <OnboardingJobPanel job={job} onJob={(next) => { setJob(next); if (finished(next.state)) props.reload(); }}
      reset={finished(job.state) ? { label: 'Close', onReset: () => setJob(null) } : undefined} />
  </Section>;
}

function SlotsSection(props: { status: DeviceStatusView; slots: SlotView[]; selected: string | null; reload: () => void }): ReactElement {
  const { toast } = useFeedback();
  const [starting, setStarting] = useState(false);
  const check = props.status.check;
  const checking = check?.state === 'checking';
  const startCheck = async () => {
    setStarting(true);
    try {
      await api(`${PRIMARY_DEVICE_API}/check`, { method: 'POST', bodyJson: {} });
      props.reload();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setStarting(false);
    }
  };
  const { placement, device, activity } = props.status;
  const users = [...new Set([...(placement?.users ?? []).map(user => user.id), ...props.slots.map(slot => slot.androidUser)])];
  const checked = props.slots.map(slot => slot.checkedAt).filter((time): time is string => Boolean(time)).sort();
  const ready = device?.reachable && device.booted;
  const disabled = !ready || starting || checking || Boolean(props.status.job || props.status.workspaceLink || activity?.kind === 'step');
  return <Section title="Accounts on the Device" flush
    description={checked[0] ? 'Oldest recorded check ' + formatWhen(checked[0]) : 'Device inventory has not been verified yet.'}
    actions={<ConfirmAction confirm={{ label: "Check", onPress: () => void startCheck() }} title="Check the primary device?"
      detail={<div className="primary-device-confirm">The scan opens each WhatsApp app and takes one to two minutes. Anyone using Primary switches to Web during the scan.</div>} disabled={disabled}>
      <Button icon={<ScanLine size={15} />} busy={starting || checking} disabled={disabled}>
        {checking ? 'Scanning accounts' : 'Scan Device Accounts…'}
      </Button>
    </ConfirmAction>}>
    {check?.state === 'failed' ? <Alert tone="error" withIcon title="The device check did not finish" detail={check.error} /> : null}
    {check?.state === 'done' && check.finishedAt ? <BodyParagraph type="secondary">Checked {formatWhen(check.finishedAt)}.</BodyParagraph> : null}
    {props.slots.length ? <div className="pool-map">{users.map(id => {
      const user = placement?.users.find(item => item.id === id);
      const android = device?.androidUsers.find(item => item.id === id);
      const running = user?.running ?? android?.running;
      return <section className="primary-device-user" key={id}>
        <div className="pool-user">
          <h4>{androidUserLabel(id, user?.label ?? android?.label)}</h4>
          {running !== undefined && <BodyText type="secondary">{running ? 'Running' : 'Stopped'}</BodyText>}
        </div>
        {(['whatsapp', 'business'] as const).map(app => <DeviceApp key={app} app={app}
          capacity={user?.apps.find(item => item.app === app)} placement={placement}
          slots={props.slots.filter(slot => slot.androidUser === id && slot.app === app)}
          selected={props.selected} ready={Boolean(ready)} />)}
      </section>;
    })}</div> : !props.status.problem && <EmptyState compact icon={<Unplug size={22} />} title="No accounts read yet"
      description="Scan the device to read which accounts its WhatsApp apps hold." />}
  </Section>;
}

function DeviceApp(props: {
  app: SlotView['app']; capacity: CapacityUserView['apps'][number] | undefined;
  placement: PlacementView | null | undefined; slots: SlotView[]; selected: string | null; ready: boolean;
}) {
  const { app, capacity, placement, slots } = props;
  const occupied = slots.filter(slot => slot.state !== 'free');
  const next = props.ready && slots.some(slot => slot.key === placement?.next.slot);
  const excluded = placement && (app === 'business' ? placement.businessShare === 0 : placement.businessShare === 100);
  const locked = capacity?.limit === 1 && occupied.length === 1 && slots.length > 1;
  let reason: string;
  if (!slots.length) reason = capacity?.installed === false ? 'Not installed' : 'No inventory';
  else if (occupied.some(slot => slot.movedTo)) reason = 'Clear the previous registration before adding an account.';
  else if (occupied.some(slot => slot.state === 'logged-out' && slot.phoneNumber)) reason = 'Reserved for sign-in';
  else if (occupied.length === slots.length) {
    const registered = occupied.every(slot => slot.state === 'registered');
    reason = registered ? (occupied.length === 1 ? 'Full' : 'Full · Shared identity') : 'No free place';
  } else if (!props.ready) reason = 'Device unavailable';
  else if (!capacity) reason = 'Placement unknown';
  else if (capacity.refusal) reason = capacity.refusal;
  else if (excluded) {
    const policy = app === 'business' ? 'WhatsApp only by default' : 'Business only by default';
    reason = occupied.length ? policy : 'Empty · ' + policy;
  } else reason = occupied.length ? 'Sharing allowed' : 'Empty app';
  const identity = capacity?.identity;
  return <section className="primary-device-app" aria-label={appName(app)}>
    <h5>{appName(app)}</h5>
    <div className="m-list">
      {occupied.map(slot => <div key={slot.key} id={'pool-' + slot.key}>
        <SlotRow slot={slot} selected={props.selected === slot.key} />
      </div>)}
      {next ? <div className="pool-vacancy pool-next"><ArrowRight size={16} aria-hidden="true" />
        <span>Next account{occupied.length > 0 ? ' · Shared identity' : ' · Empty app'}</span></div>
        : <div className="pool-vacancy">{locked && occupied.length < slots.length && <Lock size={16} aria-hidden="true" />}<span>{reason}</span></div>}
    </div>
    {identity && <div className="pool-route"><Globe size={14} aria-hidden="true" />{appIdentityText(identity)}</div>}
  </section>;
}

function SlotRow(props: { slot: SlotView; selected: boolean }): ReactElement {
  const context = useAccountContext();
  const { slot } = props;
  const state = slotState(slot.state);
  if (slot.movedTo) {
    const target = slot.movedTo;
    const user = target.androidUser === slot.androidUser ? '' : ` on Android user ${target.androidUser}`;
    return <EntityRow title="Previous registration" subtitle={`Moved to ${appName(target.app)}${user}`}
      tone={state.tone} selected={props.selected} />;
  }
  const account = slot.account;
  const group = account ? context.accounts.find(candidate => candidate.whatsAppAccountId === account.whatsAppAccountId)
    ?? context.accounts.find(candidate => candidate.whatsAppSessionId === account.whatsAppSessionId) : undefined;
  const title = account?.displayName ?? slot.profileName ?? slot.phoneNumber ?? 'Unknown account';
  const subtitle = [
    slot.phoneNumber !== title ? slot.phoneNumber : null,
    slot.state !== 'registered' ? state.text : null,
    !account ? 'Not an account of this console' : null
  ].filter(Boolean).join(' · ');
  return <EntityRow
    leading={<AccountAvatar name={title} src={group?.profilePictureUrl} size={34} />}
    title={title}
    subtitle={subtitle}
    tone={state.tone} selected={props.selected}
    onClick={group ? () => context.selectAccount(group, true, { tab: 'primary' }) : undefined}
    trailing={group ? <ChevronRight size={16} aria-hidden="true" /> : null}
  />;
}

function RecentJobs(props: { jobs: OnboardingView[] }): ReactElement | null {
  if (!props.jobs.length) return null;
  return <Section title="Recent connects and moves" description="Kept until the console restarts.">
    <div className="m-list">
      {props.jobs.map((job) => {
        const tone = job.state === 'done' ? (job.providers.some((p) => p.state !== 'linked') ? 'warning' : 'ok')
          : job.state === 'failed' ? 'critical' : job.state === 'canceled' ? 'neutral' : 'info';
        const what = job.moveTo ? `Move to ${appName(job.moveTo)}` : 'Connect';
        const outcome = job.state === 'done' ? (job.providers.some((p) => p.state !== 'linked') ? 'Done, some links failed' : 'Done')
          : job.state === 'failed' ? 'Failed' : job.state === 'canceled' ? 'Canceled' : 'Running';
        return <EntityRow key={job.id}
          title={job.displayName}
          subtitle={[what, job.updatedAt ? formatWhen(job.updatedAt) : null, job.error ?? null].filter(Boolean).join(' · ')}
          meta={<StatusLabel tone={tone}>{outcome}</StatusLabel>} />;
      })}
    </div>
  </Section>;
}

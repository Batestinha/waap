import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, App, Button, Popconfirm, Typography } from '@m3/ui';
import { Activity, AppWindow, ExternalLink, RefreshCw, Smartphone, Unplug } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { useAccountContext } from '../../app/AccountContext';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { AsyncBoundary } from '../../components/AsyncState';
import {
  EmptyState, EntityRow, FactList, MetricGrid, MetricTile, RowIcon, Section, StatusLabel, Toolbar, formatWhen
} from '../../components/modern';
import { OnboardingJobPanel } from '../sessions/PrimaryDeviceConnect';
import { PlacementSection } from './PlacementSection';
import {
  activityTone, androidUserLabel, appName, appVersions, finished, isDeviceStatusView, PRIMARY_DEVICE_API, slotState,
  type DeviceStatusView, type OnboardingView, type SlotAccount, type SlotView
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
      ? <PrimaryDeviceContent status={data} reload={state.reload} />
      : <div className="m-page primary-device-page">
        <EmptyState icon={<Smartphone size={22} />} title="This install has no primary device"
          description="Accounts link from Connect account with a QR code or a pairing code, scanned or typed on the device that holds each account." />
      </div>}
  </AsyncBoundary>;
}

function PrimaryDeviceContent(props: { status: DeviceStatusView; reload: () => void }): ReactElement {
  const { status } = props;
  const device = status.device;
  const slots = status.slots ?? [];
  const runningUsers = device?.androidUsers.filter((user) => user.running).length ?? 0;
  return <div className="m-page primary-device-page">
    <Toolbar
      start={<>
        <StatusLabel tone={activityTone(status.activity?.kind)}>{status.activity?.text ?? 'Not known'}</StatusLabel>
        <Typography.Text type="secondary">Updated {formatWhen(new Date())}</Typography.Text>
      </>}
      end={<Button icon={<RefreshCw size={15} />} onClick={props.reload} aria-label="Refresh" />}
    />
    {status.problem ? <Alert type="error" showIcon message={status.problem} /> : null}
    <MetricGrid label="Primary device summary">
      <MetricTile icon={<Smartphone size={15} />} label="Device"
        value={!device ? 'Not known' : !device.reachable ? 'Offline' : device.booted ? 'Running' : 'Starting'}
        detail={device ? `${runningUsers} of ${device.androidUsers.length} Android ${device.androidUsers.length === 1 ? 'user' : 'users'} running` : undefined}
        tone={!device || !device.reachable ? 'critical' : device.booted ? 'ok' : 'warning'} />
      <MetricTile icon={<Activity size={15} />} label="Now" value={status.activity?.kind === 'idle' ? 'Idle' : 'Busy'}
        detail={status.activity?.kind === 'idle' ? undefined : status.activity?.text} tone={activityTone(status.activity?.kind)} />
      {(status.capacity ?? []).map((app) => <MetricTile key={app.app} icon={<AppWindow size={15} />} label={app.name}
        value={`${app.used} of ${app.total}`} detail={app.free ? `${app.free} free ${app.free === 1 ? 'place' : 'places'}` : 'Full'}
        tone={app.free ? 'ok' : 'warning'} />)}
    </MetricGrid>
    <RunningJob status={status} reload={props.reload} />
    <SlotsSection status={status} slots={slots} reload={props.reload} />
    {status.placement ? <PlacementSection placement={status.placement} reload={props.reload} /> : null}
    <RecentJobs jobs={(status.recent ?? []).filter((job) => job.id !== status.job?.id)} />
    <Section title="Device details">
      <FactList facts={[
        ...appVersions(status),
        { label: 'Android users', value: device?.androidUsers.map((user) => `${androidUserLabel(user.id, user.label)}${user.running ? '' : ' (stopped)'}`).join(', ') || null },
        { label: 'Primary display', value: status.viewport
          ? status.viewport.available ? `${status.viewport.width} × ${status.viewport.height}${status.viewport.resizable ? ', follows the viewer\'s size' : ''}${status.viewport.input ? '' : ', view only'}` : 'Not available'
          : 'Not offered by this device' },
        { label: 'Service revision', value: status.revision ?? null, technical: true }
      ]} />
    </Section>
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

function SlotsSection(props: { status: DeviceStatusView; slots: SlotView[]; reload: () => void }): ReactElement {
  const { message } = App.useApp();
  const [starting, setStarting] = useState(false);
  const check = props.status.check;
  const checking = check?.state === 'checking';
  const startCheck = async () => {
    setStarting(true);
    try {
      await api(`${PRIMARY_DEVICE_API}/check`, { method: 'POST', bodyJson: {} });
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setStarting(false);
    }
  };
  const users = [...new Set(props.slots.map((slot) => slot.androidUser))].sort((a, b) => a - b);
  const label = (id: number) => androidUserLabel(id, props.status.device?.androidUsers.find((user) => user.id === id)?.label);
  const lastChecked = props.slots.map((slot) => slot.checkedAt).filter((at): at is string => Boolean(at)).sort().at(-1);
  return <Section title="Accounts on the device"
    description={`Each WhatsApp app on each Android user holds up to ${props.status.placement?.appSharing === 'never' ? 'one account by the placement policy' : 'two accounts, which then share its identity on the device'}.${lastChecked ? ` Last read from the device ${formatWhen(lastChecked)}.` : ''}`}
    actions={<Popconfirm title="Check the primary device?"
      description={<div className="primary-device-confirm">The device opens each WhatsApp app to read which account it holds. This takes a minute or two; anyone using Primary moves to Linked device meanwhile.</div>}
      okText="Check" onConfirm={() => void startCheck()} disabled={checking || Boolean(props.status.job)}>
      <Button icon={<RefreshCw size={15} />} loading={starting || checking} disabled={checking || Boolean(props.status.job)}>
        {checking ? 'Checking the device' : 'Check the device'}
      </Button>
    </Popconfirm>}>
    {check?.state === 'failed' ? <Alert type="error" showIcon message="The device check did not finish" description={check.error} /> : null}
    {check?.state === 'done' && check.finishedAt ? <Typography.Paragraph type="secondary">Checked {formatWhen(check.finishedAt)}.</Typography.Paragraph> : null}
    {props.slots.length ? users.map((user) => <div key={user} className="primary-device-user">
      <Typography.Text strong className="primary-device-user-title">{label(user)}</Typography.Text>
      <div className="m-list">
        {props.slots.filter((slot) => slot.androidUser === user).map((slot) => <SlotRow key={slot.key} slot={slot} oneAccountPerApp={props.status.placement?.appSharing === 'never'} />)}
      </div>
    </div>) : <EmptyState compact icon={<Unplug size={22} />} title="No accounts read yet"
      description="Check the device to read which accounts its WhatsApp apps hold." />}
  </Section>;
}

function SlotRow(props: { slot: SlotView; oneAccountPerApp: boolean }): ReactElement {
  const context = useAccountContext();
  const { slot } = props;
  const state = slotState(slot.state);
  const open = (account: SlotAccount) => {
    const group = context.accounts.find((candidate) => candidate.whatsAppAccountId === account.whatsAppAccountId)
      ?? context.accounts.find((candidate) => candidate.whatsAppSessionId === account.whatsAppSessionId);
    if (group) context.selectAccount(group, true);
  };
  const title = slot.account?.displayName ?? slot.profileName ?? (slot.state === 'free' ? `Free place ${slot.index}` : slot.phoneNumber ?? 'Unknown account');
  const subtitle = [appName(slot.app), slot.state === 'free'
    ? (props.oneAccountPerApp && slot.index === 2 ? 'Unused: the policy keeps one account per app'
      : slot.takesAccount ? 'Can take an account' : 'Needs place 1 used first')
    : slot.phoneNumber !== title ? slot.phoneNumber : null,
    slot.state !== 'free' && !slot.account ? 'Not an account of this console' : null].filter(Boolean).join(' · ');
  return <EntityRow
    leading={<RowIcon tone={state.tone}><Smartphone size={16} /></RowIcon>}
    title={title}
    subtitle={subtitle}
    meta={<StatusLabel tone={state.tone}>{state.text}</StatusLabel>}
    trailing={slot.account ? <Button size="small" icon={<ExternalLink size={14} />} onClick={() => open(slot.account!)}
      aria-label={`Open ${slot.account.displayName}`}>Open</Button> : null}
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

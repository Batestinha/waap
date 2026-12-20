import { useFeedback, Alert, Button, ConfirmAction, Space, BodyText, BodyParagraph } from "#ui";
import { ActionIcon } from '../../components/ActionIcon';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';

import { ScanLine, Smartphone, Unplug } from "../../components/ActionSymbols";
import { ChevronRight } from "#ui/icons";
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
  activityTone, androidUserLabel, appName, appVersions, finished, isDeviceStatusView, PRIMARY_DEVICE_API, slotState,
  type DeviceStatusView, type OnboardingView, type SlotView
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
  const deviceState = !device ? 'Device status unknown' : !device.reachable ? 'Device offline' : device.booted ? 'Device running' : 'Device starting';
  return <div className="m-page primary-device-page">
    <PageActions secondary={[{ id: 'refresh', label: 'Refresh status', icon: <ActionIcon name="refresh" />, run: props.reload }]} />
    <Space wrap>
        <StatusLabel tone={!device || !device.reachable ? 'critical' : device.booted ? activityTone(status.activity?.kind ?? 'idle') : 'warning'}>
          {deviceState}
        </StatusLabel>
        {status.activity?.text && status.activity.kind !== 'idle' ? <BodyText>{status.activity.text}</BodyText> : null}
        {device ? <BodyText type="secondary">{runningUsers} of {device.androidUsers.length} Android users running</BodyText> : null}
    </Space>
    {status.problem ? <Alert tone="error" withIcon title={status.problem} /> : null}
    <RunningJob status={status} reload={props.reload} />
    <SlotsSection status={status} slots={slots} reload={props.reload} />
    {status.placement ? <PlacementSection placement={status.placement} reload={props.reload} /> : null}
    <RecentJobs jobs={(status.recent ?? []).filter((job) => job.id !== status.job?.id)} />
    <Section title="Device details" flush>
      <FactList facts={[
        ...appVersions(status).map(version => ({ ...version, technical: true })),
        ...(status.capacity ?? []).map(app => ({ label: `${app.name} capacity`, value: `${app.used} of ${app.total} in use · ${app.free} free`, technical: true })),
        { label: 'Android users', value: device?.androidUsers.map((user) => `${androidUserLabel(user.id, user.label)}${user.running ? '' : ' (stopped)'}`).join(', ') || null, technical: true },
        { label: 'Primary display', value: status.viewport
          ? status.viewport.available ? `${status.viewport.width} × ${status.viewport.height}${status.viewport.resizable ? ', follows the viewer\'s size' : ''}${status.viewport.input ? '' : ', view only'}` : 'Not available'
          : 'Not offered by this device', technical: true },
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
  const users = [...new Set(props.slots.map((slot) => slot.androidUser))].sort((a, b) => a - b);
  const label = (id: number) => androidUserLabel(id, props.status.device?.androidUsers.find((user) => user.id === id)?.label);
  const lastChecked = props.slots.map((slot) => slot.checkedAt).filter((at): at is string => Boolean(at)).sort().at(-1);
  return <Section title="Accounts on the device" flush
    description={`Each WhatsApp app on each Android user holds up to ${props.status.placement?.appSharing === 'never' ? 'one account by the placement policy' : 'two accounts, which then share its identity on the device'}.${lastChecked ? ` Last read from the device ${formatWhen(lastChecked)}.` : ''}`}
    actions={<ConfirmAction confirm={{ label: "Check", onPress: () => void startCheck() }} title="Check the primary device?"
      detail={<div className="primary-device-confirm">The device opens each WhatsApp app to read which account it holds. This takes a minute or two; anyone using Primary moves to Web meanwhile.</div>} disabled={checking || Boolean(props.status.job)}>
      <Button icon={<ScanLine size={15} />} busy={starting || checking} disabled={checking || Boolean(props.status.job)}>
        {checking ? 'Scanning accounts' : 'Scan device accounts'}
      </Button>
    </ConfirmAction>}>
    {check?.state === 'failed' ? <Alert tone="error" withIcon title="The device check did not finish" detail={check.error} /> : null}
    {check?.state === 'done' && check.finishedAt ? <BodyParagraph type="secondary">Checked {formatWhen(check.finishedAt)}.</BodyParagraph> : null}
    {props.slots.length ? users.map((user) => <DeviceUser key={user} label={label(user)}
      slots={props.slots.filter(slot => slot.androidUser === user)}
      oneAccountPerApp={props.status.placement?.appSharing === 'never'} />)
      : <EmptyState compact icon={<Unplug size={22} />} title="No accounts read yet"
      description="Scan the device to read which accounts its WhatsApp apps hold." />}
  </Section>;
}

function DeviceUser(props: { label: string; slots: SlotView[]; oneAccountPerApp: boolean }): ReactElement {
  const apps = [...new Set(props.slots.map(slot => slot.app))];
  return <section className="primary-device-user" aria-label={props.label}>
    <h4 className="primary-device-user-title">{props.label}</h4>
    <div className="primary-device-apps">{apps.map(app => {
      const slots = props.slots.filter(slot => slot.app === app);
      const occupied = slots.filter(slot => slot.state !== 'free');
      const free = slots.filter(slot => slot.state === 'free' && slot.takesAccount).length;
      const blockedSecond = slots.some(slot => slot.index === 2 && slot.state === 'free' && !slot.takesAccount);
      return <section className="primary-device-app" key={app} aria-label={appName(app)}>
        <h5>{appName(app)}</h5>
        <p>{free === 1 ? 'Room for one account' : free > 1 ? `Room for ${free} accounts` : 'No places available'}
          {blockedSecond ? props.oneAccountPerApp ? ' · policy allows one account per app' : ' · the second place opens after the first is used' : null}
        </p>
        {occupied.length > 0 ? <div className="m-list">{occupied.map(slot => <SlotRow key={slot.key} slot={slot} />)}</div> : null}
      </section>;
    })}</div>
  </section>;
}

function SlotRow(props: { slot: SlotView }): ReactElement {
  const context = useAccountContext();
  const { slot } = props;
  const state = slotState(slot.state);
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
    tone={state.tone}
    onClick={group ? () => context.selectAccount(group, true) : undefined}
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

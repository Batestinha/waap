import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, App, Button, Popconfirm, Select, Space, Typography } from '@m3/ui';
import { ArrowRightLeft, Link2, List } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { EntityRow, FactList, Section, StatusLabel, formatWhen, type Tone } from '../../components/modern';
import { OnboardingJobPanel } from './PrimaryDeviceConnect';
import { AccountPlacementBlock } from '../primaryDevice/PlacementSection';
import {
  androidUserLabel, appName, finished, PRIMARY_DEVICE_API, providerName, relinkText, slotState,
  type DeviceAccountView, type OnboardingView, type PrimaryDeviceApp
} from '../primaryDevice/primaryDeviceModel';

/** Starts "Link with the primary device" for an account; the job shows in the account's primary device panel. */
export async function startDeviceLink(whatsAppSessionId: string, target?: 'bot'): Promise<OnboardingView> {
  return api<OnboardingView>(`${PRIMARY_DEVICE_API}/connect`, { method: 'POST', bodyJson: { whatsAppSessionId, ...(target ? { target } : {}) } });
}

/**
 * "Link with the primary device", after a confirmation: the device links every connection of the account that is not
 * linked (and the console's WhatsApp Web), stopping the bot while each links.
 */
export function DeviceLinkButton(props: {
  onLink: () => void;
  botOnly?: boolean;
  disabled?: boolean | undefined;
  loading?: boolean | undefined;
  primary?: boolean | undefined;
  size?: 'small' | undefined;
  label?: string | undefined;
  ariaLabel?: string | undefined;
}): ReactElement {
  return <Popconfirm title="Link with the primary device?"
    description={<div className="primary-device-confirm">
      {props.botOnly ? 'The primary device links the bot connection for this account.' : 'The primary device links the bot connection and the WhatsApp Web viewer for this account.'}
      {' The runtime pauses while the bot links and resumes afterward.'}
    </div>}
    okText="Link" onConfirm={props.onLink} disabled={Boolean(props.disabled)}>
    <Button type={props.primary ? 'primary' : 'default'} size={props.size ?? 'middle'} icon={<Link2 size={props.size ? 14 : 15} />}
      loading={Boolean(props.loading)} disabled={Boolean(props.disabled)} aria-label={props.ariaLabel}>
      {props.label ?? 'Link with the primary device'}
    </Button>
  </Popconfirm>;
}

/**
 * Where the account lives on the primary device (app and Android user), the device's connect or move of it,
 * moving it to the other WhatsApp app, its linked devices as WhatsApp lists them, and the automatic relinks.
 */
export function PrimaryDeviceAccountPanel(props: {
  sessionId: string;
  view: DeviceAccountView;
  /** Some of the account's connections are not linked: linking is the next step. */
  needsLink: boolean;
  job: OnboardingView | null;
  onJob: (job: OnboardingView | null) => void;
  onLink: () => void;
  linking: boolean;
  reload: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const { view, job } = props;
  const [moving, setMoving] = useState(false);
  const [listing, setListing] = useState(false);
  const [savedCompanion, setSavedCompanion] = useState<{ source: DeviceAccountView; result: DeviceAccountView } | null>(null);
  const companion = savedCompanion?.source === view ? savedCompanion.result.companion : view.companion;
  const [savingExit, setSavingExit] = useState(false);
  const slot = view.slot;
  const held = slot?.state === 'registered';
  const state = slot ? slotState(slot.state) : { text: 'Not on this device', tone: 'neutral' as Tone };
  const running = Boolean(job && !finished(job.state));
  const checkingDevices = view.linkedDevices?.state === 'checking';
  const blocked = running || Boolean(view.busyWith) || checkingDevices;

  const move = async (app: PrimaryDeviceApp) => {
    setMoving(true);
    try {
      props.onJob(await api<OnboardingView>(`${PRIMARY_DEVICE_API}/move`, {
        method: 'POST',
        // The confirmation named what depends on a critical account.
        bodyJson: { whatsAppSessionId: props.sessionId, app, ...(view.placement?.critical ? { confirmCritical: true } : {}) }
      }));
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setMoving(false);
    }
  };
  const listDevices = async () => {
    setListing(true);
    try {
      await api(`${PRIMARY_DEVICE_API}/accounts/${encodeURIComponent(props.sessionId)}/linked-devices`, { method: 'POST', bodyJson: {} });
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setListing(false);
    }
  };

  return <Section title="Primary device"
    description="The device that holds this account's WhatsApp. Each connection below is a linked device of it, and the primary device links them by itself."
    actions={<StatusLabel tone={state.tone}>{held && view.app ? `In ${appName(view.app)}` : state.text}</StatusLabel>}>
    {view.problem ? <Alert type="warning" showIcon message={view.problem} /> : null}
    {companion ? <>
      <FactList facts={[
        { label: 'Whatsmeow companion', value: companion.model },
        { label: 'Device profile', value: companion.applied ? 'Applied' : 'Reserved · applies at next relink' },
        { label: 'Operating system', value: companion.os },
        { label: 'Pairing label', value: companion.pairingLabel },
        { label: 'Network exit', value: [companion.route, companion.state].filter(Boolean).join(' · ') },
        { label: 'Routing policy', value: companion.enforced ? 'Required on connection' : 'Report only' },
        { label: 'Routing status', value: companion.detail }
      ]} />
      {!held ? <label>External primary exit <Select aria-label="External primary exit" allowClear disabled={savingExit}
        value={companion.manualExit} placeholder="Choose your device’s exit" options={companion.exits.map(value => ({
          value, label: value === 'host' ? 'Host address' : value
        }))}
        onChange={async value => {
          setSavingExit(true);
          try {
            const result = await api<DeviceAccountView>(`${PRIMARY_DEVICE_API}/accounts/${encodeURIComponent(props.sessionId)}/companion-exit`, { method: 'PUT', bodyJson: { exit: value ?? null } });
            setSavedCompanion({ source: view, result });
          } catch (error) { message.error(errorMessage(error)); } finally { setSavingExit(false); }
        }} /></label> : null}
    </> : null}
    {slot ? <FactList facts={[
      { label: 'WhatsApp app', value: appName(slot.app) },
      { label: 'Android user', value: androidUserLabel(slot.androidUser, view.androidUserLabel) },
      { label: 'On the device', value: state.text },
      { label: 'Last read from the device', value: slot.checkedAt ? formatWhen(slot.checkedAt) : 'Never' },
      { label: 'Place', value: slot.key, technical: true }
    ]} /> : <Typography.Paragraph type="secondary">
      The primary device does not hold this account, so it cannot link it. Connect account with the account's number moves it there:
      WhatsApp then logs it out of the device that holds it now. Or link a connection by hand below.
    </Typography.Paragraph>}
    {slot && !held ? <Alert type="warning" showIcon message={`The primary device shows this account as ${state.text.toLowerCase()}.`}
      description="WhatsApp no longer runs the account there. Connect account with its number registers it again; WhatsApp sends a code for it." /> : null}
    {job ? <OnboardingJobPanel job={job} onJob={(next) => { props.onJob(next); if (finished(next.state)) props.reload(); }}
      reset={finished(job.state) ? { label: 'Close', onReset: () => props.onJob(null) } : undefined} /> : null}
    {view.busyWith && !running ? <Alert type="info" showIcon message={view.busyWith} description="It does one thing at a time: try again when it finishes." /> : null}
    {held && !running ? <Space wrap>
      <DeviceLinkButton onLink={props.onLink} primary={props.needsLink} loading={props.linking} disabled={blocked} />
      {view.moveTo.map((app) => <Popconfirm key={app}
        title={`Move the account to ${appName(app)}?`}
        description={<div className="primary-device-confirm">
          {view.placement?.critical ? <Alert type="warning" showIcon message={`Critical account: ${view.placement.critical}.`}
            description="It is offline for some minutes while it moves." className="primary-device-confirm-critical" /> : null}
          The primary device registers the number in {appName(app)}. WhatsApp then logs out every linked device:
          the bots and the console's WhatsApp Web are offline for some minutes while the primary device links them again.
          The chat history on the primary device stays in {view.app ? appName(view.app) : 'the app it leaves'}.
        </div>}
        okText="Move" onConfirm={() => void move(app)} disabled={blocked}>
        <Button icon={<ArrowRightLeft size={15} />} loading={moving} disabled={blocked}>Move to {appName(app)}</Button>
      </Popconfirm>)}
      <Popconfirm title="List this account's linked devices?"
        description={<div className="primary-device-confirm">The primary device opens Linked devices in WhatsApp. This takes about a minute; anyone using Primary moves to Linked device meanwhile.</div>}
        okText="List" onConfirm={() => void listDevices()} disabled={blocked}>
        <Button icon={<List size={15} />} loading={listing || checkingDevices} disabled={blocked}>
          {checkingDevices ? 'Reading linked devices' : 'Show linked devices'}
        </Button>
      </Popconfirm>
    </Space> : null}
    {view.placement ? <AccountPlacementBlock sessionId={props.sessionId} placement={view.placement} reload={props.reload} /> : null}
    <LinkedDevices view={view} />
    <AutomaticRelinks view={view} />
  </Section>;
}

function LinkedDevices(props: { view: DeviceAccountView }): ReactElement | null {
  const devices = props.view.linkedDevices;
  if (!devices || (devices.state === 'checking' && !devices.devices.length)) return null;
  return <div className="primary-device-linked-devices">
    <Typography.Text strong>Linked devices</Typography.Text>
    {devices.state === 'failed' ? <Alert type="error" showIcon message="The linked devices could not be read" description={devices.error} /> : null}
    {devices.finishedAt ? <Typography.Text type="secondary"> · read {formatWhen(devices.finishedAt)}</Typography.Text> : null}
    {devices.devices.length ? <div className="m-list">
      {devices.devices.map((device, index) => <EntityRow key={`${device.name}:${index}`} title={device.name} subtitle={device.status} />)}
    </div> : devices.state === 'done' ? <Typography.Paragraph type="secondary">WhatsApp lists no linked device for this account.</Typography.Paragraph> : null}
  </div>;
}

function AutomaticRelinks(props: { view: DeviceAccountView }): ReactElement | null {
  if (!props.view.relinks.length) return null;
  return <div className="primary-device-relinks">
    <Typography.Text strong>Automatic relinks</Typography.Text>
    <Typography.Paragraph type="secondary">When WhatsApp logs a connection out, the console links it again through the primary device, at most {props.view.relinks[0]?.limit ?? 6} times a day each.</Typography.Paragraph>
    {props.view.relinks.map((relink) => <div key={relink.providerId} className="primary-device-relink">
      <Typography.Text>{providerName(relink.providerId)}</Typography.Text>
      <Typography.Text type="secondary">{relinkText(relink)}</Typography.Text>
    </div>)}
  </div>;
}

/** Follows the account's device record while the device works on it. */
export function useDeviceAccountPolling(view: DeviceAccountView | null, job: OnboardingView | null, reload: () => void): void {
  const active = Boolean((job && !finished(job.state)) || view?.linkedDevices?.state === 'checking' || view?.busyWith);
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(reload, 3000);
    return () => window.clearInterval(timer);
  }, [active, reload]);
}

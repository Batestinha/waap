import {
  useFeedback, Alert, Button, Collapse, Input, Space, BodyText, BodyParagraph, PasswordField, ButtonGroup,
  RadioGroup,
} from "#ui";
import type { ReactElement, ReactNode } from 'react';
import { useCallback, useEffect, useState } from 'react';

import { ExternalLink, Play, Square } from "lucide-react";
import { Plus } from "#ui/icons";
import { api, errorMessage } from '../../api/client';
import { FactList, SettingRow, StatusLabel, type Tone } from '../../components/modern';
import {
  APP_NAMES, finished, isDeviceStatusView, nextPlacementText, ONBOARDING_BASE, PRIMARY_DEVICE_API, providerName,
  type DeviceStatusView, type OnboardingState, type OnboardingView, type PrimaryDeviceApp
} from '../primaryDevice/primaryDeviceModel';

export { APP_NAMES, finished, ONBOARDING_BASE, type OnboardingView, type PrimaryDeviceApp } from '../primaryDevice/primaryDeviceModel';

interface OnboardingInfo {
  available: boolean;
  onboarding: OnboardingView | null;
}

const BASE = ONBOARDING_BASE;
const PRIMARY_DEVICE_STATUS = `${PRIMARY_DEVICE_API}/status`;

const STATE_TEXT: Record<OnboardingState, { text: string; tone: Tone }> = {
  checking: { text: 'Checking the primary device', tone: 'info' },
  registering: { text: 'Registering the number on the primary device', tone: 'info' },
  'code-required': { text: 'Waiting for the code WhatsApp sent', tone: 'warning' },
  'pin-required': { text: 'Waiting for the two-step verification PIN', tone: 'warning' },
  linking: { text: 'Linking the account', tone: 'info' },
  done: { text: 'Connected', tone: 'ok' },
  failed: { text: 'Not connected', tone: 'critical' },
  canceled: { text: 'Canceled', tone: 'neutral' }
};

const PROVIDER_TONE: Record<OnboardingView['providers'][number]['state'], Tone> = { waiting: 'neutral', linking: 'info', linked: 'ok', failed: 'critical' };

function stateText(job: OnboardingView): { text: string; tone: Tone } {
  if (job.state === 'code-required' && job.code?.source === 'sim') return { text: 'Reading the code from the SIM…', tone: 'info' };
  if (job.state === 'done' && job.providers.some(provider => provider.state !== 'linked')) {
    return { text: 'Registered · linking incomplete', tone: 'warning' };
  }
  if (!job.moveTo) return STATE_TEXT[job.state];
  const app = APP_NAMES[job.moveTo];
  if (job.state === 'registering') return { text: `Registering the number in ${app}`, tone: 'info' };
  if (job.state === 'done') return { text: `Moved to ${app}`, tone: 'ok' };
  if (job.state === 'failed') return { text: 'Not moved', tone: 'critical' };
  return STATE_TEXT[job.state];
}

/**
 * Connects an account from its number when this install has a primary device: the device
 * registers the number if needed and types every provider's pairing code. Without one, or for
 * a QR code, the manual form (`manualLink`) is the way.
 */
export function PrimaryDeviceConnect(props: { initialNumber?: string | undefined; manualLink: ReactNode; onOpenAccount: (sessionId: string, device?: 'bot' | 'web') => void }): ReactElement {
  const { message } = useFeedback();
  const [info, setInfo] = useState<OnboardingInfo | null>(null);
  const [job, setJob] = useState<OnboardingView | null>(null);
  const [phoneNumber, setPhoneNumber] = useState(props.initialNumber ?? '');
  const [lookupError, setLookupError] = useState('');
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [displayName, setDisplayName] = useState('');
  const [app, setApp] = useState<PrimaryDeviceApp | 'policy'>('policy');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setLookupError('');
    api<OnboardingInfo>(BASE).then((value) => {
      if (!live) return;
      setInfo(value);
      // Pick up an onboarding that is still running (the drawer was closed meanwhile).
      if (value.onboarding && !finished(value.onboarding.state)) setJob(value.onboarding);
    }).catch((failure: unknown) => {
      if (live) setLookupError(errorMessage(failure));
    });
    return () => { live = false; };
  }, [lookupAttempt]);

  const start = useCallback(async () => {
    setBusy(true);
    try {
      setJob(await api<OnboardingView>(BASE, { method: 'POST', bodyJson: {
        phoneNumber: phoneNumber.trim(), displayName: displayName.trim(), ...(app === 'policy' ? {} : { app })
      } }));
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }, [message, phoneNumber, displayName, app]);

  if (lookupError) return <Space direction="vertical"><Alert type="warning" message="Primary device lookup failed" description={lookupError}
    action={<Button onClick={() => setLookupAttempt(value => value + 1)}>Retry</Button>} />
    <Collapse items={[{ key: 'manual', label: 'Link manually instead', children: props.manualLink }]} /></Space>;
  if (!info) return <BodyParagraph type="secondary">Checking for a primary device…</BodyParagraph>;
  if (!info.available) return <>{props.manualLink}</>;

  const manual = <Collapse ghost size="small" items={[{ key: 'manual', label: 'Link by hand (QR code or pairing code)', children: props.manualLink }]} />;

  if (!job) {
    return <div className="link-account-form">
      <BodyParagraph type="secondary">
        Enter the account's number. The primary device registers it if it does not hold it yet, then links every connection method by itself.
        You only type the code WhatsApp sends when it registers a new number.
      </BodyParagraph>
      <DeviceRoomNote app={app} />
      <SettingRow label="WhatsApp number" help="With country code." stacked>
        <Input value={phoneNumber} onChange={(event) => setPhoneNumber(event.target.value)} placeholder="+351 912 345 678" inputMode="tel" aria-label="WhatsApp number" />
      </SettingRow>
      <SettingRow label="Name" help="The account's WhatsApp profile name, up to 25 characters." stacked>
        <Input value={displayName} maxLength={25} onChange={(event) => setDisplayName(event.target.value)} placeholder="Example bot" aria-label="Name" />
      </SettingRow>
      <SettingRow label="WhatsApp app" help="Where the primary device registers a number it does not hold yet." stacked>
        <RadioGroup className="stacked-choices" value={app} onChange={event => setApp(event.target.value)} aria-label="WhatsApp app" options={[
          { value: 'policy', label: 'As the placement policy says' },
          { value: 'business', label: 'WhatsApp Business' },
          { value: 'whatsapp', label: 'WhatsApp' }
        ]} />
      </SettingRow>
      <Button variant="primary" fullWidth icon={<Play size={15} />} busy={busy} disabled={!phoneNumber.trim() || !displayName.trim()}
        onClick={() => void start()}>
        Connect
      </Button>
      {manual}
    </div>;
  }

  return <div className="link-account-form">
    <OnboardingJobPanel job={job} onJob={setJob} onOpenAccount={props.onOpenAccount}
      reset={{ label: job.moveTo ? 'Connect an account' : 'Connect another', onReset: () => setJob(null) }} />
  </div>;
}

/**
 * Room for a new account on the primary device, and where the placement policy puts the next one. Says nothing when
 * the device's record cannot be read.
 */
function DeviceRoomNote(props: { app: PrimaryDeviceApp | 'policy' }): ReactElement | null {
  const [status, setStatus] = useState<DeviceStatusView | null>(null);
  useEffect(() => {
    let live = true;
    api<unknown>(PRIMARY_DEVICE_STATUS).then((value) => { if (live && isDeviceStatusView(value)) setStatus(value); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  if (!status?.available || !status.capacity) return null;
  if (status.activity?.kind === 'offline') {
    return <Alert type="warning" showIcon message="The primary device is offline" description={status.activity.text} />;
  }
  const room = status.capacity.filter((app) => app.free > 0).map((app) => `${app.free} in ${app.name}`);
  if (status.placement && props.app === 'policy') {
    const next = status.placement.next;
    return <Alert type={next.slot === null ? 'warning' : 'info'} showIcon
      message={next.slot === null ? 'By the placement policy, no place can take another account.' : `The next account goes to ${nextPlacementText(next)}.`}
      description={[next.slot === null ? next.reason : null,
        status.job ? `It is ${status.job.moveTo ? 'moving' : 'connecting'} ${status.job.displayName} now: connect this account when that finishes.` : null]
        .filter(Boolean).join(' ') || undefined} />;
  }
  if (!room.length) {
    return <Alert type="warning" showIcon message="The primary device has no free place for another account."
      description="Each WhatsApp app holds two accounts on each Android user. Link this account by hand, or free a place first." />;
  }
  return <Alert type="info" showIcon message={`Free on the primary device: ${room.join(', ')}.`}
    description={status.job ? `It is ${status.job.moveTo ? 'moving' : 'connecting'} ${status.job.displayName} now: connect this account when that finishes.` : undefined} />;
}

/**
 * A running or finished onboarding or move: its state, the code or PIN a person enters while
 * WhatsApp needs one, and each provider's link. Polls the job until it finishes.
 */
export function OnboardingJobPanel(props: {
  job: OnboardingView;
  onJob: (job: OnboardingView) => void;
  onOpenAccount?: ((sessionId: string, device?: 'bot' | 'web') => void) | undefined;
  reset?: { label: string; onReset: () => void } | undefined;
}): ReactElement {
  const { message } = useFeedback();
  const { job, onJob } = props;
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (finished(job.state)) return undefined;
    const timer = setInterval(() => {
      api<OnboardingView>(`${BASE}/${encodeURIComponent(job.id)}`).then(onJob).catch(() => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [job.id, job.state, onJob]);

  const send = useCallback(async (path: string, body: Record<string, string>) => {
    setBusy(true);
    try {
      onJob(await api<OnboardingView>(path, { method: 'POST', bodyJson: body }));
      setSecret('');
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }, [message, onJob]);

  const status = stateText(job);
  const codeWhere = job.code?.channel === 'sms' ? 'by SMS to the number'
    : job.code?.channel === 'voice' ? 'by a voice call to the number'
      : job.code?.channel === 'whatsapp-other-device' ? `to WhatsApp on ${job.code.destination ?? 'the device that holds the number now'}`
        : 'to the number';
  return <Space direction="vertical" size="middle" className="full-width">
      <div>
        <BodyText strong>{job.displayName}</BodyText>
        <BodyText type="secondary"> · {job.phoneNumber}</BodyText>
        <div><StatusLabel tone={status.tone}>{status.text}</StatusLabel></div>
      </div>
      {job.state === 'code-required' || job.state === 'pin-required' ? <>
        {job.retryMessage ? <Alert type="warning" showIcon message={job.retryMessage} /> : null}
        <SettingRow label={job.state === 'code-required' ? '6-digit code' : 'Two-step verification PIN'}
          help={job.state === 'code-required'
            ? job.code?.source === 'sim'
              ? `WhatsApp sent it ${codeWhere}. The number's SIM is on this install's card, which enters the code by itself; type it here only if you have it sooner.`
              : `WhatsApp sent it ${codeWhere}.`
            : 'The PIN set for this account in WhatsApp.'} stacked>
          <ButtonGroup className="full-width">
            {job.state === 'code-required'
              ? <Input value={secret} onChange={(event) => setSecret(event.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={7} aria-label="6-digit code" />
              : <PasswordField value={secret} onChange={(event) => setSecret(event.target.value)} inputMode="numeric" maxLength={6} aria-label="Two-step verification PIN" />}
            <Button variant="primary" busy={busy} disabled={!secret.trim()}
              onClick={() => void send(`${BASE}/${encodeURIComponent(job.id)}/${job.state === 'code-required' ? 'code' : 'pin'}`,
                job.state === 'code-required' ? { code: secret.trim() } : { pin: secret.trim() })}>
              Submit
            </Button>
          </ButtonGroup>
        </SettingRow>
      </> : null}
      {job.state === 'linking' || finished(job.state) ? <FactList facts={job.providers.map((provider) => ({
        label: providerName(provider.providerId),
        // Why a step waits or failed shows as text: a tooltip alone hid it (12-07, a compatibility check).
        value: <div className="primary-device-step">
          <StatusLabel tone={PROVIDER_TONE[provider.state]} title={provider.detail}>{provider.state}</StatusLabel>
          {provider.detail && provider.state !== 'linked' ? <BodyText type="secondary">{provider.detail}</BodyText> : null}
        </div>
      }))} /> : null}
      {finished(job.state) && job.whatsAppSessionId && props.onOpenAccount && job.providers.filter(provider => provider.state !== 'linked').map(provider => {
        const device = provider.providerId === 'console-workspace' || provider.providerId === 'web' ? 'web' : 'bot';
        return <Button key={provider.providerId} onClick={() => props.onOpenAccount?.(job.whatsAppSessionId!, device)}>
          {device === 'web' ? 'Recover WhatsApp Web viewer link' : 'Recover bot connection'}
        </Button>;
      })}
      {job.state === 'failed' && job.error ? <Alert type="error" showIcon message={job.error} /> : null}
      <Space wrap>
        {!finished(job.state)
          ? <Button icon={<Square size={14} />} busy={busy} onClick={() => void send(`${BASE}/${encodeURIComponent(job.id)}/cancel`, {})}>Cancel</Button>
          : null}
        {job.state === 'done' && job.providers.every(provider => provider.state === 'linked') && job.whatsAppSessionId && props.onOpenAccount
          ? <Button variant="primary" icon={<ExternalLink size={14} />} onClick={() => props.onOpenAccount?.(job.whatsAppSessionId!)}>Open account</Button>
          : null}
        {finished(job.state) && props.reset
          ? <Button icon={<Plus size={14} />} onClick={props.reset.onReset}>{props.reset.label}</Button>
          : null}
      </Space>
    </Space>;
}

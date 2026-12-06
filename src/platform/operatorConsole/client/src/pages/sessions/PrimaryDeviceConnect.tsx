import type { ReactElement, ReactNode } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Collapse, Input, Space, Typography } from 'antd';
import { ExternalLink, Play, Plus, Square } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { FactList, SettingRow, StatusLabel, type Tone } from '../../components/modern';

type OnboardingState = 'checking' | 'registering' | 'code-required' | 'pin-required' | 'linking' | 'done' | 'failed' | 'canceled';

interface OnboardingView {
  id: string;
  state: OnboardingState;
  phoneNumber: string;
  displayName: string;
  code?: { channel: 'whatsapp-other-device' | 'sms' | 'voice' | 'unknown' | null; destination: string | null };
  retryMessage?: string;
  providers: Array<{ providerId: string; state: 'waiting' | 'linking' | 'linked' | 'failed'; detail?: string }>;
  whatsAppSessionId?: string;
  error?: string;
}

interface OnboardingInfo {
  available: boolean;
  onboarding: OnboardingView | null;
}

const BASE = '/api/v1/primary-device/onboarding';

const STATE_TEXT: Record<OnboardingState, { text: string; tone: Tone }> = {
  checking: { text: 'Checking the primary device', tone: 'info' },
  registering: { text: 'Registering the number on the primary device', tone: 'info' },
  'code-required': { text: 'Waiting for the code WhatsApp sent', tone: 'warning' },
  'pin-required': { text: 'Waiting for the two-step verification PIN', tone: 'warning' },
  linking: { text: 'Linking the providers', tone: 'info' },
  done: { text: 'Connected', tone: 'ok' },
  failed: { text: 'Not connected', tone: 'critical' },
  canceled: { text: 'Canceled', tone: 'neutral' }
};

const PROVIDER_TEXT: Record<string, string> = { whatsmeow: 'whatsmeow (primary)', baileys: 'Baileys', web: 'WhatsApp Web', 'console-workspace': 'WhatsApp Web in the console' };
const PROVIDER_TONE: Record<OnboardingView['providers'][number]['state'], Tone> = { waiting: 'neutral', linking: 'info', linked: 'ok', failed: 'critical' };

const finished = (state: OnboardingState) => state === 'done' || state === 'failed' || state === 'canceled';

/**
 * Connects an account from its number when this install has a primary device: the device
 * registers the number if needed and types every provider's pairing code. Without one, or for
 * a QR code, the manual form (`manualLink`) is the way.
 */
export function PrimaryDeviceConnect(props: { manualLink: ReactNode; onOpenAccount: (sessionId: string) => void }): ReactElement {
  const { message } = App.useApp();
  const [info, setInfo] = useState<OnboardingInfo | null>(null);
  const [job, setJob] = useState<OnboardingView | null>(null);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api<OnboardingInfo>(BASE).then((value) => {
      if (!live) return;
      setInfo(value);
      // Pick up an onboarding that is still running (the drawer was closed meanwhile).
      if (value.onboarding && !finished(value.onboarding.state)) setJob(value.onboarding);
    }).catch(() => {
      if (live) setInfo({ available: false, onboarding: null });
    });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!job || finished(job.state)) return undefined;
    const timer = setInterval(() => {
      api<OnboardingView>(`${BASE}/${encodeURIComponent(job.id)}`).then(setJob).catch(() => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [job?.id, job?.state]);

  const send = useCallback(async (path: string, body: Record<string, string>) => {
    setBusy(true);
    try {
      setJob(await api<OnboardingView>(path, { method: 'POST', bodyJson: body }));
      setSecret('');
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }, [message]);

  if (!info) return <Typography.Paragraph type="secondary">Checking for a primary device…</Typography.Paragraph>;
  if (!info.available) return <>{props.manualLink}</>;

  const manual = <Collapse ghost size="small" items={[{ key: 'manual', label: 'Link by hand (QR code or pairing code)', children: props.manualLink }]} />;

  if (!job) {
    return <div className="link-account-form">
      <Typography.Paragraph type="secondary">
        Enter the account's number. The primary device registers it if it does not hold it yet, then links every connection method by itself.
        You only type the code WhatsApp sends when it registers a new number.
      </Typography.Paragraph>
      <SettingRow label="WhatsApp number" help="With country code." stacked>
        <Input value={phoneNumber} onChange={(event) => setPhoneNumber(event.target.value)} placeholder="+351 912 345 678" inputMode="tel" aria-label="WhatsApp number" />
      </SettingRow>
      <SettingRow label="Name" help="The account's WhatsApp profile name, up to 25 characters." stacked>
        <Input value={displayName} maxLength={25} onChange={(event) => setDisplayName(event.target.value)} placeholder="Topo & Maré bot" aria-label="Name" />
      </SettingRow>
      <Button type="primary" block icon={<Play size={15} />} loading={busy} disabled={!phoneNumber.trim() || !displayName.trim()}
        onClick={() => void send(BASE, { phoneNumber: phoneNumber.trim(), displayName: displayName.trim() })}>
        Connect
      </Button>
      {manual}
    </div>;
  }

  const status = STATE_TEXT[job.state];
  const codeWhere = job.code?.channel === 'sms' ? 'by SMS to the number'
    : job.code?.channel === 'voice' ? 'by a voice call to the number'
      : job.code?.channel === 'whatsapp-other-device' ? `to WhatsApp on ${job.code.destination ?? 'the device that holds the number now'}`
        : 'to the number';
  return <div className="link-account-form">
    <Space direction="vertical" size="middle" className="full-width">
      <div>
        <Typography.Text strong>{job.displayName}</Typography.Text>
        <Typography.Text type="secondary"> · {job.phoneNumber}</Typography.Text>
        <div><StatusLabel tone={status.tone}>{status.text}</StatusLabel></div>
      </div>
      {job.state === 'code-required' || job.state === 'pin-required' ? <>
        {job.retryMessage ? <Alert type="warning" showIcon message={job.retryMessage} /> : null}
        <SettingRow label={job.state === 'code-required' ? '6-digit code' : 'Two-step verification PIN'}
          help={job.state === 'code-required' ? `WhatsApp sent it ${codeWhere}.` : 'The PIN set for this account in WhatsApp.'} stacked>
          <Space.Compact className="full-width">
            {job.state === 'code-required'
              ? <Input value={secret} onChange={(event) => setSecret(event.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={7} aria-label="6-digit code" />
              : <Input.Password value={secret} onChange={(event) => setSecret(event.target.value)} inputMode="numeric" maxLength={6} aria-label="Two-step verification PIN" />}
            <Button type="primary" loading={busy} disabled={!secret.trim()}
              onClick={() => void send(`${BASE}/${encodeURIComponent(job.id)}/${job.state === 'code-required' ? 'code' : 'pin'}`,
                job.state === 'code-required' ? { code: secret.trim() } : { pin: secret.trim() })}>
              Submit
            </Button>
          </Space.Compact>
        </SettingRow>
      </> : null}
      {job.state === 'linking' || finished(job.state) ? <FactList facts={job.providers.map((provider) => ({
        label: PROVIDER_TEXT[provider.providerId] ?? provider.providerId,
        value: <StatusLabel tone={PROVIDER_TONE[provider.state]} title={provider.detail}>{provider.state}</StatusLabel>
      }))} /> : null}
      {job.state === 'done' && job.providers.some((p) => p.state !== 'linked')
        ? <Alert type="warning" showIcon message="Some connection methods did not link. Link them from the account's Transport Providers tab." /> : null}
      {job.state === 'failed' && job.error ? <Alert type="error" showIcon message={job.error} /> : null}
      <Space wrap>
        {!finished(job.state)
          ? <Button icon={<Square size={14} />} loading={busy} onClick={() => void send(`${BASE}/${encodeURIComponent(job.id)}/cancel`, {})}>Cancel</Button>
          : null}
        {job.state === 'done' && job.whatsAppSessionId
          ? <Button type="primary" icon={<ExternalLink size={14} />} onClick={() => props.onOpenAccount(job.whatsAppSessionId!)}>Open account</Button>
          : null}
        {finished(job.state)
          ? <Button icon={<Plus size={14} />} onClick={() => { setJob(null); setSecret(''); }}>Connect another</Button>
          : null}
      </Space>
    </Space>
  </div>;
}

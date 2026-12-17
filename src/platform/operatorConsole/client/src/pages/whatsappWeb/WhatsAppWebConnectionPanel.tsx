import { ActionIcon } from '../../components/ActionIcon';
import type { ReactElement } from 'react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, App, Button, Dropdown, Space, Switch, Typography } from '@m3/ui';
import { ExternalLink, RotateCw, ShieldAlert, Square } from 'lucide-react';
import { useOptionalPageData } from '../../app/hooks';
import { api, ApiError, errorMessage, withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { FactList, Section, SettingRow, StatusLabel, formatWhen, type Tone } from '../../components/modern';
import type { WhatsAppWebStatus } from '../../types';
import { PrimaryDeviceWorkspaceLink } from './PrimaryDeviceWorkspaceLink';
import { CompatibilityTargetSwitch } from './WhatsAppWebPage';
import { whatsAppWebPagePath } from './WhatsAppWebOverlay';

const STATE: Record<WhatsAppWebStatus['state'], { label: string; tone: Tone }> = {
  running: { label: 'Open', tone: 'ok' },
  starting: { label: 'Opening', tone: 'info' },
  stopped: { label: 'Closed', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'critical' }
};

/**
 * Accounts → Linked devices → WhatsApp Web (USER 12-11): the health of the account's WhatsApp Web device and its
 * controls, laid out like Bot connection. The viewer itself lives in WhatsApp Remote workspace; this tab links there.
 */
export function WhatsAppWebConnectionPanel(props: { whatsAppSessionId: string; runtimeBindingId?: string | undefined; label: string;
  refreshKey: number; onAuthLost: () => void }): ReactElement {
  const navigate = useNavigate();
  const { message, modal } = App.useApp();
  const [busy, setBusy] = useState<'reload' | 'stop' | 'clear' | 'overlay' | null>(null);
  const path = withQueryParams('/api/v1/whatsapp-web/status', { whatsAppSessionId: props.whatsAppSessionId, display: 'web' });
  const state = useOptionalPageData<WhatsAppWebStatus>(props.whatsAppSessionId ? path : null, props.refreshKey, props.onAuthLost);
  const run = async (action: 'reload' | 'stop' | 'clear' | 'overlay', request: () => Promise<unknown>, done: string) => {
    setBusy(action);
    try {
      await request();
      message.success(done);
      state.reload();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) props.onAuthLost();
      else message.error(errorMessage(failure));
    } finally { setBusy(null); }
  };
  const body = { whatsAppSessionId: props.whatsAppSessionId, display: 'web' };
  const openInNativeUi = () => { if (props.runtimeBindingId) navigate(whatsAppWebPagePath(props.runtimeBindingId, { place: 'web' })); };
  return <AsyncBoundary state={state}>{status => {
    // The status answers for the Linked device window; another place's window is not this device's health.
    const web = status.display === undefined || status.display === 'web';
    const lane = web ? STATE[status.state] ?? STATE.stopped : STATE.stopped;
    const open = web && status.running;
    const signedIn = status.identityStatus === 'matched';
    const mismatched = status.identityStatus === 'mismatched';
    const choice = status.choices?.linkedDevice;
    return <div className="m-sections whatsapp-web-connection">
      <Section title="WhatsApp Web" actions={<>
        <Button type="primary" icon={<ExternalLink size={15} />} disabled={!props.runtimeBindingId || choice?.view === false} onClick={openInNativeUi}>Open WhatsApp Remote</Button>
        <Dropdown trigger={['click']} menu={{ items: [
          { key: 'reload', label: 'Reload', icon: <RotateCw size={16} />, disabled: !open || busy !== null,
            onClick: () => void run('reload', () => api('/api/v1/whatsapp-web/reload', { method: 'POST', bodyJson: body }), 'WhatsApp Web reloaded.') },
          { key: 'stop', label: 'Close', icon: <Square size={16} />, disabled: !open || busy !== null,
            onClick: () => void run('stop', () => api('/api/v1/whatsapp-web/stop', { method: 'POST', bodyJson: body }), 'WhatsApp Web closed.') },
          { key: 'refresh', label: 'Refresh status', icon: <ActionIcon name="refresh" />, onClick: state.reload },
        ] }}>
          <Button type="text" icon={<ActionIcon name="overflow" />} aria-label="WhatsApp Web actions" />
        </Dropdown>
      </>}>
        <Space wrap>
          <StatusLabel tone={lane.tone}>{lane.label}</StatusLabel>
          {mismatched ? <StatusLabel tone="critical">Signed in as another number</StatusLabel>
            : signedIn ? <StatusLabel tone="ok">Signed in as this account</StatusLabel>
            : <StatusLabel tone="neutral">Sign-in not checked yet</StatusLabel>}
          {open && status.lastFrameAt ? <Typography.Text type="secondary">Last picture {formatWhen(status.lastFrameAt)}</Typography.Text> : null}
        </Space>
        <FactList facts={[
          { label: 'Account', value: props.label },
          { label: 'Expected number', value: status.expectedAccountPhoneNumber ?? null },
          { label: 'Signed in as', value: signedIn && status.expectedAccountPhoneNumber ? status.expectedAccountPhoneNumber
            : status.observedWid ? `+${status.observedWid.split('@')[0]?.split(':')[0]}` : 'Not seen yet' },
          { label: 'Watching now', value: open ? `${status.viewerCount} ${status.viewerCount === 1 ? 'viewer' : 'viewers'}` : null },
          { label: 'Page', value: open ? status.title : null, technical: true },
          { label: 'Address', value: null, copy: open ? status.url ?? undefined : undefined, technical: true },
          { label: 'Profile folder', value: null, copy: status.profilePath ?? undefined, technical: true },
          { label: 'Session', value: null, copy: props.whatsAppSessionId, technical: true }
        ]} />
        {mismatched ? <Alert type="error" showIcon message="WhatsApp Web is signed in to a different number"
          description={`Expected ${status.expectedAccountPhoneNumber ?? props.label}. Clear the sign-in below, then link it with the primary device again.`} /> : null}
        {web && status.state === 'failed' && status.lastError ? <Alert type="error" showIcon message="WhatsApp Web failed" description={status.lastError} /> : null}
        {choice?.notice ? <Alert type="info" showIcon message={choice.notice} /> : null}
        {signedIn && !mismatched ? <Alert type="success" showIcon message="Signed in to WhatsApp as this account." /> : null}
        <div className="runtime-start-options">
          <SettingRow label="Floating WhatsApp Remote window" help="Show WhatsApp Remote bubble on every page (all accounts).">
            <Switch checked={status.settings.overlayEnabled} loading={busy === 'overlay'} aria-label="Floating WhatsApp Remote window"
              onChange={enabled => void run('overlay', () => api('/api/v1/whatsapp-web/settings', { method: 'PATCH', bodyJson: { overlayEnabled: enabled } }),
                enabled ? 'The WhatsApp Remote bubble shows on every page.' : 'The WhatsApp Remote bubble is hidden.')} />
          </SettingRow>
          <SettingRow label="Live compatibility checks" help="Run the release's WhatsApp Web checks on this account." stacked>
            <CompatibilityTargetSwitch key={props.whatsAppSessionId} sessionId={props.whatsAppSessionId} onAuthLost={props.onAuthLost} />
          </SettingRow>
        </div>
      </Section>
      <Section title="Link with the primary device" description="The primary device enters WhatsApp's link code for WhatsApp Web: nothing to scan.">
        <PrimaryDeviceWorkspaceLink whatsAppSessionId={props.whatsAppSessionId} onAuthLost={props.onAuthLost} />
        <Space wrap>
          <Button danger icon={<ShieldAlert size={15} />} loading={busy === 'clear'} disabled={busy !== null}
            onClick={() => modal.confirm({
              title: 'Clear WhatsApp Web\'s sign-in?',
              content: 'This closes WhatsApp Web and deletes its browser profile on the server. It must be linked again before WhatsApp Remote\'s Linked device works.',
              okText: 'Clear sign-in', okButtonProps: { danger: true },
              onOk: () => run('clear', () => api('/api/v1/whatsapp-web/profile', { method: 'DELETE', bodyJson: { whatsAppSessionId: props.whatsAppSessionId, confirm: true } }),
                'WhatsApp Web\'s sign-in was cleared.')
            })}>Clear sign-in</Button>
        </Space>
      </Section>
    </div>;
  }}</AsyncBoundary>;
}

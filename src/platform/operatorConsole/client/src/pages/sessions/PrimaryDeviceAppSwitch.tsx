import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { App, Button, Popconfirm, Space, Typography } from 'antd';
import { ArrowRightLeft } from 'lucide-react';
import { api, ApiError, errorMessage } from '../../api/client';
import { SettingRow } from '../../components/modern';
import { APP_NAMES, finished, OnboardingJobPanel, type OnboardingView, type PrimaryDeviceApp } from './PrimaryDeviceConnect';

interface AccountAppView {
  held: boolean;
  app: PrimaryDeviceApp | null;
  moveTo: PrimaryDeviceApp[];
  move: OnboardingView | null;
  problem?: string;
}

/**
 * Which WhatsApp app holds the account on the primary device (WhatsApp or WhatsApp Business),
 * and an on-demand move to the other one. Shows nothing when the install has no primary device
 * or the device does not hold the account.
 */
export function PrimaryDeviceAppSwitch(props: { sessionId: string }): ReactElement | null {
  const { message } = App.useApp();
  const [view, setView] = useState<AccountAppView | null>(null);
  const [job, setJob] = useState<OnboardingView | null>(null);
  const [busy, setBusy] = useState(false);
  const path = `/api/v1/primary-device/accounts/${encodeURIComponent(props.sessionId)}/app`;

  const load = useCallback(async () => {
    try {
      const next = await api<AccountAppView>(path);
      setView(next);
      // Pick up a move that is still running (the page was reloaded meanwhile).
      if (next.move && !finished(next.move.state)) setJob(next.move);
    } catch (error) {
      setView(error instanceof ApiError && error.status === 404 ? null : { held: false, app: null, moveTo: [], move: null, problem: errorMessage(error) });
    }
  }, [path]);

  useEffect(() => { void load(); }, [load]);

  const move = useCallback(async (app: PrimaryDeviceApp) => {
    setBusy(true);
    try {
      setJob(await api<OnboardingView>('/api/v1/primary-device/move', { method: 'POST', bodyJson: { whatsAppSessionId: props.sessionId, app } }));
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }, [message, props.sessionId]);

  if (job) {
    return <SettingRow label="WhatsApp app" help="Moving the account on the primary device." stacked>
      <OnboardingJobPanel job={job} onJob={setJob}
        reset={finished(job.state) ? { label: 'Close', onReset: () => { setJob(null); void load(); } } : undefined} />
    </SettingRow>;
  }
  if (!view || !view.held || !view.app) return null;
  const current = APP_NAMES[view.app];
  return <SettingRow label="WhatsApp app" help={`The primary device holds this account in ${current}.`}>
    <Space wrap>
      <Typography.Text>{current}</Typography.Text>
      {view.moveTo.map((app) => <Popconfirm key={app}
        title={`Move the account to ${APP_NAMES[app]}?`}
        description={<div>
          The primary device registers the number in {APP_NAMES[app]}. WhatsApp then logs out every linked device:
          the bots and the console's WhatsApp Web are offline for some minutes while the primary device links them again.
          The chat history on the primary device stays in {current}.
        </div>}
        okText="Move" onConfirm={() => void move(app)}>
        <Button icon={<ArrowRightLeft size={14} />} loading={busy}>Move to {APP_NAMES[app]}</Button>
      </Popconfirm>)}
    </Space>
  </SettingRow>;
}

import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Input, Spin, Switch } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { SettingsSection, SettingRow } from '../../components/modern';
import { runAction } from '../crew/crewModel';
import { errorMessage } from '../../api/client';

export function InstallationPage(props: RoutedPageProps) {
  const { modal } = App.useApp();
  const [enabled, setEnabled] = useState<boolean>();
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setEnabled((await runAction<{ profilesV2: boolean }>('crew.overview', {})).profilesV2); setError(''); }
    catch (failure) { setError(errorMessage(failure)); }
  }, []);
  useEffect(() => { void load(); }, [load, props.refreshKey]);
  const change = (next: boolean) => {
    let reason = '';
    modal.confirm({ title: next ? 'Enable shared Bot Profiles?' : 'Return to account-specific profiles?',
      content: <Input.TextArea aria-label="Reason for changing the profile model" placeholder="Reason" onChange={event => { reason = event.target.value; }} />,
      onOk: async () => {
        if (!reason.trim()) throw new Error('Enter a reason for the change.');
        await runAction('profiles.v2.set', { enabled: next, reason: reason.trim(), confirm: true });
        await load();
      } });
  };
  if (error) return <Alert type="error" message={error} action={<Button onClick={() => void load()}>Retry</Button>} />;
  if (enabled === undefined) return <Spin />;
  return <SettingsSection title="Profiles"><SettingRow label="Shared Bot Profiles" help="Crews and solo bots use the same profile library. Each chat keeps its own data and access rules.">
    <Switch aria-label="Shared Bot Profiles" checked={enabled} onChange={change} />
  </SettingRow></SettingsSection>;
}

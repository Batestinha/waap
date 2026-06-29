import type { ReactElement } from 'react';
import { useState } from 'react';
import { App, Button, Card, Descriptions, Drawer, Form, Input, InputNumber, Select, Space, Switch, Tabs } from 'antd';
import { Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { StatusTag } from '../../components/StatusTag';
import { asRecord, stringValue } from '../../components/value';
import type { BotProfileState, LauncherState, WhatsappConnectionState } from '../../types';
import { api, errorMessage } from '../../api/client';

export function ProfilesPage(props: RoutedPageProps): ReactElement {
  const state = usePageData<LauncherState>('/api/v1/profiles', props.refreshKey, props.onAuthLost);
  const [selectedEnvFile, setSelectedEnvFile] = useState('');

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const selected = data.profiles.find((profile) => profile.envFile === selectedEnvFile) ?? data.selectedProfile ?? data.profiles[0] ?? null;
        return (
          <div className="page-grid two-column">
            <Space direction="vertical" size="large" className="full-width">
              <CreateProfileCard onCreated={state.reload} />
              <Card title="Accounts & Profiles">
                <ResourceTable
                  rows={data.profiles}
                  preferredColumns={['botAccountDisplayName', 'botProfileDisplayName', 'botAccountId', 'botProfileId', 'appPort', 'envFile']}
                  onInspect={(row) => setSelectedEnvFile(stringValue(asRecord(row).envFile))}
                  actions={(row) => <StatusTag value={asRecord(row).bot && asRecord(asRecord(row).bot).running ? 'running' : 'stopped'} />}
                />
              </Card>
              <Card title="Launcher Logs">
                <pre className="log-block">{data.launcher.logs || 'No launcher logs.'}</pre>
              </Card>
            </Space>
            <ProfileDrawer
              profile={selected}
              open={Boolean(selected)}
              onClose={() => setSelectedEnvFile('')}
              onChanged={state.reload}
              refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost}
            />
          </div>
        );
      }}
    </AsyncBoundary>
  );
}

function CreateProfileCard(props: { onCreated: () => void }): ReactElement {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  return (
    <Card title="Create Profile" extra={<Button onClick={() => setOpen(true)}>New profile</Button>}>
      <Drawer title="Create Bot Profile" open={open} onClose={() => setOpen(false)} width={560}>
        <Form
          layout="vertical"
          initialValues={{
            appPort: 3200,
            settings: {
              enableWhatsappRuntime: true,
              startOnOperatorConsoleBoot: true,
              waLinkMethod: 'pairing_code',
              waPairingCodeIntervalMs: 60000,
              waPairingCodeShowNotification: true
            }
          }}
          onFinish={async (values) => {
            try {
              await api('/api/v1/profiles', { method: 'POST', bodyJson: values });
              message.success('Profile created.');
              setOpen(false);
              props.onCreated();
            } catch (error) {
              message.error(errorMessage(error));
            }
          }}
        >
          <Form.Item name="botAccountId" label="Bot account ID" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="botAccountDisplayName" label="Bot account display name"><Input /></Form.Item>
          <Form.Item name="botProfileId" label="Bot profile ID" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="botProfileDisplayName" label="Bot profile display name"><Input /></Form.Item>
          <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} /></Form.Item>
          <Form.Item name={['settings', 'waLinkMethod']} label="Link method"><Select options={[{ value: 'pairing_code', label: 'Pairing code' }, { value: 'qr', label: 'QR' }]} /></Form.Item>
          <Button type="primary" htmlType="submit">Create</Button>
        </Form>
      </Drawer>
    </Card>
  );
}

function ProfileDrawer(props: {
  profile: BotProfileState | null;
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement | null {
  const { message } = App.useApp();
  const profile = props.profile;
  const connection = useOptionalPageData<WhatsappConnectionState>(
    profile ? `/api/v1/profiles/${encodeURIComponent(profile.envFile)}/wa-account-connection` : null,
    props.refreshKey,
    props.onAuthLost
  );

  if (!profile) return null;

  const run = async (kind: 'start' | 'stop' | 'restart') => {
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}/${kind}`, { method: 'POST' });
      message.success(`${kind} requested.`);
      props.onChanged();
      connection.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <Drawer title={profile.botProfileDisplayName ?? profile.botProfileId} open={props.open} onClose={props.onClose} width={760}>
      <Tabs
        items={[
          {
            key: 'overview',
            label: 'Overview',
            children: (
              <Space direction="vertical" size="large" className="full-width">
                <Space wrap>
                  <Button type="primary" icon={<Play size={15} />} onClick={() => void run('start')}>Start</Button>
                  <Button icon={<Square size={15} />} onClick={() => void run('stop')}>Stop</Button>
                  <Button icon={<RefreshCw size={15} />} onClick={() => void run('restart')}>Restart</Button>
                  <Button danger icon={<Trash2 size={15} />} onClick={async () => {
                    try {
                      await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}`, { method: 'DELETE' });
                      message.success('Profile deleted.');
                      props.onChanged();
                      props.onClose();
                    } catch (error) {
                      message.error(errorMessage(error));
                    }
                  }}>Delete</Button>
                </Space>
                <Descriptions bordered size="small" column={1}>
                  <Descriptions.Item label="Account">{profile.botAccountDisplayName ?? profile.botAccountId}</Descriptions.Item>
                  <Descriptions.Item label="Profile">{profile.botProfileDisplayName ?? profile.botProfileId}</Descriptions.Item>
                  <Descriptions.Item label="Runtime"><StatusTag value={profile.bot.running ? 'running' : 'stopped'} /></Descriptions.Item>
                  <Descriptions.Item label="Base URL">{profile.appBaseUrl}</Descriptions.Item>
                  <Descriptions.Item label="Env file">{profile.envFile}</Descriptions.Item>
                </Descriptions>
              </Space>
            )
          },
          {
            key: 'linking',
            label: 'WhatsApp Linking',
            children: (
              <AsyncBoundary state={connection}>
                {(data) => (
                  <Space direction="vertical" size="large" className="full-width">
                    <Descriptions bordered size="small" column={1}>
                      <Descriptions.Item label="State"><StatusTag value={data.runtimeStatus?.state ?? 'unknown'} /></Descriptions.Item>
                      <Descriptions.Item label="Ready"><StatusTag value={data.runtimeStatus?.whatsappReady ? 'ready' : 'not ready'} /></Descriptions.Item>
                      <Descriptions.Item label="Bot WID">{data.runtimeStatus?.botWid ?? 'Unset'}</Descriptions.Item>
                      <Descriptions.Item label="Pairing code">{data.runtimeStatus?.pairingCode?.code ?? 'Unset'}</Descriptions.Item>
                    </Descriptions>
                    {data.runtimeStatus?.qrCode?.matrix?.length ? <pre className="qr-matrix">{data.runtimeStatus.qrCode.matrix.join('\n')}</pre> : null}
                    {data.runtimeStatusError ? <JsonDeveloperPanel title="Runtime Error" value={data.runtimeStatusError} defaultOpen /> : null}
                  </Space>
                )}
              </AsyncBoundary>
            )
          },
          {
            key: 'settings',
            label: 'Runtime Settings',
            children: <ProfileSettingsForm profile={profile} onChanged={props.onChanged} />
          },
          {
            key: 'logs',
            label: 'Logs',
            children: <pre className="log-block">{profile.logs || 'No profile logs.'}</pre>
          }
        ]}
      />
    </Drawer>
  );
}

function ProfileSettingsForm(props: { profile: BotProfileState; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  return (
    <Form
      layout="vertical"
      initialValues={props.profile.settings}
      onValuesChange={async (_changed, values) => {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/settings`, { method: 'POST', bodyJson: values });
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Form.Item name="enableWhatsappRuntime" label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="startOnOperatorConsoleBoot" label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="waLinkMethod" label="Link method"><Select options={[{ value: 'pairing_code', label: 'Pairing code' }, { value: 'qr', label: 'QR' }]} /></Form.Item>
      <Form.Item name="waPairingPhoneNumber" label="Pairing phone number"><Input /></Form.Item>
      <Form.Item name="waPairingCodeIntervalMs" label="Pairing interval ms"><InputNumber min={1000} /></Form.Item>
      <Form.Item name="waPairingCodeShowNotification" label="Show pairing notification" valuePropName="checked"><Switch /></Form.Item>
    </Form>
  );
}

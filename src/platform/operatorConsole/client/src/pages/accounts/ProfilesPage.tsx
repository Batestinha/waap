import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { App, Button, Card, Descriptions, Drawer, Form, Input, InputNumber, Select, Space, Switch, Tabs } from 'antd';
import { Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { BotProfileState, LauncherState, WhatsappConnectionState } from '../../types';
import { api, errorMessage } from '../../api/client';

export function ProfilesPage(props: RoutedPageProps): ReactElement {
  const state = usePageData<LauncherState>('/api/v1/profiles', props.refreshKey, props.onAuthLost);
  const [selectedEnvFile, setSelectedEnvFile] = useState('');
  const actions = useOperatorActionRunner(state.reload);

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const selected = data.profiles.find((profile) => profile.envFile === selectedEnvFile) ?? data.selectedProfile ?? data.profiles[0] ?? null;
        return (
          <div className="page-grid two-column">
            <Space direction="vertical" size="large" className="full-width">
              <CreateProfileCard onCreated={state.reload} />
              <AccountManager profiles={data.profiles} onChanged={state.reload} />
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
              runAction={actions.runAction}
            />
            <ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} />
          </div>
        );
      }}
    </AsyncBoundary>
  );
}

function AccountManager(props: { profiles: BotProfileState[]; onChanged: () => void }): ReactElement {
  const accounts = botAccountGroups(props.profiles);
  return (
    <Card title="WhatsApp Accounts">
      <Space direction="vertical" size="middle" className="full-width">
        {accounts.map((account) => (
          <Card size="small" key={account.botAccountId} title={account.botAccountDisplayName ?? account.botAccountId}>
            <ResourceTable
              rows={account.profiles}
              preferredColumns={['botProfileDisplayName', 'botProfileId', 'envFile', 'appPort']}
              actions={(row) => <ProfileAccountAssignment profile={row as BotProfileState} accounts={accounts} onChanged={props.onChanged} />}
            />
          </Card>
        ))}
        {!accounts.length ? <span>No accounts configured.</span> : null}
      </Space>
    </Card>
  );
}

function ProfileAccountAssignment(props: { profile: BotProfileState; accounts: Array<{ botAccountId: string; botAccountDisplayName: string | null }>; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const [accountId, setAccountId] = useState(props.profile.botAccountId);
  useEffect(() => setAccountId(props.profile.botAccountId), [props.profile.botAccountId]);
  const save = async (nextAccountId: string) => {
    const account = props.accounts.find((candidate) => candidate.botAccountId === nextAccountId);
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/account`, {
        method: 'PATCH',
        bodyJson: {
          botAccountId: nextAccountId,
          botAccountDisplayName: account?.botAccountDisplayName ?? null
        }
      });
      message.success('Profile account assignment saved.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Select
      size="small"
      value={accountId}
      style={{ minWidth: 180 }}
      options={props.accounts.map((account) => ({ value: account.botAccountId, label: account.botAccountDisplayName ?? account.botAccountId }))}
      onChange={(value) => {
        setAccountId(value);
        void save(value);
      }}
    />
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
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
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
            key: 'identity',
            label: 'Names & Account',
            children: <ProfileIdentityForm profile={profile} onChanged={props.onChanged} />
          },
          {
            key: 'linking',
            label: 'WhatsApp Linking',
            children: (
              <AsyncBoundary state={connection}>
                {(data) => (
                  <Space direction="vertical" size="large" className="full-width">
                    <Space wrap>
                      <Button onClick={() => void props.runAction({
                        actionId: 'whatsapp.pairing.request',
                        body: { envFile: profile.envFile },
                        successMessage: 'Pairing code requested.',
                        onSuccess: connection.reload
                      })}>Request pairing code</Button>
                      <Button danger onClick={() => void props.runAction({
                        actionId: 'whatsapp.session.unpair',
                        body: { envFile: profile.envFile },
                        confirm: true,
                        confirmTitle: 'Unpair WhatsApp',
                        confirmContent: `Unpair WhatsApp session for ${profile.envFile}?`,
                        successMessage: 'WhatsApp session unpaired.',
                        onSuccess: connection.reload
                      })}>Unpair</Button>
                    </Space>
                    <Descriptions bordered size="small" column={1}>
                      <Descriptions.Item label="State"><StatusTag value={data.runtimeStatus?.state ?? 'unknown'} /></Descriptions.Item>
                      <Descriptions.Item label="Ready"><StatusTag value={data.runtimeStatus?.whatsappReady ? 'ready' : 'not ready'} /></Descriptions.Item>
                      <Descriptions.Item label="Bot WID">{data.runtimeStatus?.botWid ?? 'Unset'}</Descriptions.Item>
                      <Descriptions.Item label="Pairing code">{data.runtimeStatus?.pairingCode?.code ?? 'Unset'}</Descriptions.Item>
                    </Descriptions>
                    {data.runtimeStatus?.qrCode?.matrix?.length ? <QrMatrixCanvas matrix={data.runtimeStatus.qrCode.matrix} /> : null}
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

function ProfileIdentityForm(props: { profile: BotProfileState; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  return (
    <Form
      layout="vertical"
      initialValues={{
        botAccountDisplayName: props.profile.botAccountDisplayName ?? '',
        botProfileDisplayName: props.profile.botProfileDisplayName ?? '',
        botAccountId: props.profile.botAccountId
      }}
      onFinish={async (values) => {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/names`, {
            method: 'PATCH',
            bodyJson: {
              botAccountDisplayName: values.botAccountDisplayName || null,
              botProfileDisplayName: values.botProfileDisplayName || null
            }
          });
          if (values.botAccountId && values.botAccountId !== props.profile.botAccountId) {
            await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/account`, {
              method: 'PATCH',
              bodyJson: {
                botAccountId: values.botAccountId,
                botAccountDisplayName: values.botAccountDisplayName || null
              }
            });
          }
          message.success('Profile identity saved.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Form.Item name="botAccountDisplayName" label="Bot account display name"><Input /></Form.Item>
      <Form.Item name="botProfileDisplayName" label="Bot profile display name"><Input /></Form.Item>
      <Form.Item name="botAccountId" label="Bot account ID"><Input /></Form.Item>
      <Button type="primary" htmlType="submit">Save identity</Button>
    </Form>
  );
}

function QrMatrixCanvas(props: { matrix: string[] }): ReactElement | null {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !props.matrix.length) return;
    const moduleCount = props.matrix.length;
    const cellSize = Math.max(3, Math.floor(220 / moduleCount));
    canvas.width = moduleCount * cellSize;
    canvas.height = moduleCount * cellSize;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000000';
    props.matrix.forEach((row, y) => {
      [...row].forEach((cell, x) => {
        if (cell !== ' ' && cell !== '0') {
          context.fillRect(x * cellSize, y * cellSize, cellSize, cellSize);
        }
      });
    });
  }, [props.matrix]);
  if (!props.matrix.length) return null;
  return <canvas ref={canvasRef} className="qr-canvas" aria-label="WhatsApp QR code" />;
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

function botAccountGroups(profiles: BotProfileState[]): Array<{ botAccountId: string; botAccountDisplayName: string | null; profiles: BotProfileState[] }> {
  const groups = new Map<string, { botAccountId: string; botAccountDisplayName: string | null; profiles: BotProfileState[] }>();
  for (const profile of profiles) {
    const id = profile.botAccountId || profile.envFile;
    const group = groups.get(id) ?? { botAccountId: id, botAccountDisplayName: profile.botAccountDisplayName, profiles: [] };
    group.botAccountDisplayName = group.botAccountDisplayName ?? profile.botAccountDisplayName;
    group.profiles.push(profile);
    groups.set(id, group);
  }
  return [...groups.values()];
}

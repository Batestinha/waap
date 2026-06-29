import type { ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Alert, Button, Card, Descriptions, Drawer, Empty, Form, Input, InputNumber, Select, Space, Switch, Tabs, Typography } from 'antd';
import { Play, Plus, RefreshCw, Square, Trash2, Unlink } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { StatusTag } from '../../components/StatusTag';
import { asRecord, stringValue } from '../../components/value';
import type {
  BotAccountSummary,
  BotProfileState,
  BotProfileTemplateSummary,
  LauncherState,
  WhatsappConnectionState,
  WhatsappSessionState
} from '../../types';
import { api, errorMessage } from '../../api/client';

interface BotAccountGroup {
  id: string;
  botAccountId: string;
  botAccountDisplayName: string | null;
  boundWid: string | null;
  firstSeenAt: string | null;
  lastReadyAt: string | null;
  profileCount: number;
  runningProfiles: number;
  enabledProfiles: number;
  profiles: BotProfileState[];
}

export function ProfilesPage(props: RoutedPageProps): ReactElement {
  const state = usePageData<LauncherState>('/api/v1/profiles', props.refreshKey, props.onAuthLost);
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [createAccountOpen, setCreateAccountOpen] = useState(false);
  const [createProfileTemplateOpen, setCreateProfileTemplateOpen] = useState(false);
  const actions = useOperatorActionRunner(state.reload);

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const accounts = botAccountGroups(data.profiles, data.accounts ?? []);
        const selectedAccount = accounts.find((account) => account.botAccountId === selectedAccountId) ?? null;
        return (
          <>
            <Space direction="vertical" size="large" className="full-width">
              <Card title="Bot Accounts" extra={<Button icon={<Plus size={15} />} onClick={() => setCreateAccountOpen(true)}>New account</Button>}>
                <ResourceTable
                  rows={accounts}
                  preferredColumns={['botAccountDisplayName', 'botAccountId', 'boundWid', 'profileCount', 'runningProfiles', 'enabledProfiles', 'lastReadyAt']}
                  hiddenColumns={['id', 'profiles']}
                  onInspect={(row) => setSelectedAccountId(stringValue(asRecord(row).botAccountId))}
                  actions={(row) => <StatusTag value={Number(asRecord(row).runningProfiles ?? 0) > 0 ? 'running' : 'stopped'} />}
                />
              </Card>
              <Card title="Reusable Bot Profiles" extra={<Button icon={<Plus size={15} />} onClick={() => setCreateProfileTemplateOpen(true)}>New profile</Button>}>
                <ResourceTable
                  rows={data.profileTemplates ?? []}
                  preferredColumns={['botProfileDisplayName', 'botProfileId', 'bindingCount']}
                />
              </Card>
              <Card title="Launcher Logs">
                <pre className="log-block">{data.launcher.logs || 'No launcher logs.'}</pre>
              </Card>
            </Space>
            <CreateBotAccountDrawer
              open={createAccountOpen}
              onClose={() => setCreateAccountOpen(false)}
              onCreated={() => {
                setCreateAccountOpen(false);
                state.reload();
              }}
            />
            <CreateProfileTemplateDrawer
              open={createProfileTemplateOpen}
              onClose={() => setCreateProfileTemplateOpen(false)}
              onCreated={() => {
                setCreateProfileTemplateOpen(false);
                state.reload();
              }}
            />
            <AccountDrawer
              account={selectedAccount}
              accounts={accounts}
              profileTemplates={data.profileTemplates ?? []}
              open={Boolean(selectedAccount)}
              onClose={() => setSelectedAccountId('')}
              onChanged={state.reload}
              refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost}
              runAction={actions.runAction}
            />
            <ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} />
          </>
        );
      }}
    </AsyncBoundary>
  );
}

function AccountDrawer(props: {
  account: BotAccountGroup | null;
  accounts: BotAccountGroup[];
  profileTemplates: BotProfileTemplateSummary[];
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}): ReactElement | null {
  const account = props.account;
  const [selectedEnvFile, setSelectedEnvFile] = useState('');
  const [createProfileOpen, setCreateProfileOpen] = useState(false);
  const selectedProfile = useMemo(() => {
    if (!account) return null;
    return account.profiles.find((profile) => profile.envFile === selectedEnvFile)
      ?? account.profiles.find((profile) => profile.bot.running)
      ?? account.profiles[0]
      ?? null;
  }, [account, selectedEnvFile]);

  useEffect(() => {
    setSelectedEnvFile('');
  }, [account?.botAccountId]);

  const connection = useOptionalPageData<WhatsappConnectionState>(
    selectedProfile ? `/api/v1/profiles/${encodeURIComponent(selectedProfile.envFile)}/wa-account-connection` : null,
    props.refreshKey,
    props.onAuthLost
  );

  if (!account) return null;

  return (
    <>
      <Drawer
        title={account.botAccountDisplayName ?? account.botAccountId}
        open={props.open}
        onClose={props.onClose}
        width={860}
        destroyOnClose
      >
        <Tabs
          items={[
            {
              key: 'overview',
              label: 'Overview',
              children: (
                <Space direction="vertical" size="large" className="full-width">
                  <Descriptions bordered size="small" column={1}>
                    <Descriptions.Item label="Account">{account.botAccountDisplayName ?? account.botAccountId}</Descriptions.Item>
                    <Descriptions.Item label="Bot account ID">{account.botAccountId}</Descriptions.Item>
                    <Descriptions.Item label="Bound WhatsApp WID">{account.boundWid ?? 'Unbound'}</Descriptions.Item>
                    <Descriptions.Item label="Profile bindings">{account.profileCount}</Descriptions.Item>
                    <Descriptions.Item label="Running bindings">{account.runningProfiles}</Descriptions.Item>
                    <Descriptions.Item label="Last ready">{account.lastReadyAt ?? 'Never'}</Descriptions.Item>
                  </Descriptions>
                  <SessionStatusPanel session={selectedProfile?.whatsappSession} />
                </Space>
              )
            },
            {
              key: 'linking',
              label: 'WhatsApp Linking',
              children: selectedProfile ? (
                <AccountLinkingPanel
                  profile={selectedProfile}
                  profiles={account.profiles}
                  connection={connection}
                  selectedEnvFile={selectedProfile.envFile}
                  onSelectProfile={setSelectedEnvFile}
                  onChanged={props.onChanged}
                  runAction={props.runAction}
                />
              ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No profile binding attached to this account" />
            },
            {
              key: 'profiles',
              label: 'Profiles',
              children: (
                <Space direction="vertical" size="large" className="full-width">
                  <Button icon={<Plus size={15} />} onClick={() => setCreateProfileOpen(true)}>Attach profile</Button>
                  <ResourceTable
                    rows={account.profiles}
                    preferredColumns={['botBindingDisplayName', 'botBindingId', 'botProfileDisplayName', 'botProfileId', 'envFile', 'appPort', 'appBaseUrl']}
                    actions={(row) => (
                      <Space size={4}>
                        <Button size="small" onClick={() => setSelectedEnvFile(stringValue(asRecord(row).envFile))}>Select</Button>
                      </Space>
                    )}
                  />
                </Space>
              )
            },
            {
              key: 'names',
              label: 'Names',
              children: selectedProfile
                ? <ProfileIdentityForm profile={selectedProfile} onChanged={props.onChanged} />
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No profile selected" />
            },
            {
              key: 'settings',
              label: 'Runtime Settings',
              children: selectedProfile
                ? <ProfileSettingsForm profile={selectedProfile} onChanged={props.onChanged} />
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No profile selected" />
            },
            {
              key: 'logs',
              label: 'Logs',
              children: <pre className="log-block">{selectedProfile?.logs || 'No profile logs.'}</pre>
            },
            {
              key: 'danger',
              label: 'Danger Zone',
              children: selectedProfile
                ? <DangerZone profile={selectedProfile} onChanged={props.onChanged} onClose={props.onClose} runAction={props.runAction} connectionReload={connection.reload} />
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No profile selected" />
            }
          ]}
        />
      </Drawer>
      <AttachProfileDrawer
        account={account}
        profileTemplates={props.profileTemplates}
        open={createProfileOpen}
        onClose={() => setCreateProfileOpen(false)}
        onCreated={() => {
          setCreateProfileOpen(false);
          props.onChanged();
        }}
      />
    </>
  );
}

function AccountLinkingPanel(props: {
  profile: BotProfileState;
  profiles: BotProfileState[];
  connection: ReturnType<typeof useOptionalPageData<WhatsappConnectionState>>;
  selectedEnvFile: string;
  onSelectProfile: (envFile: string) => void;
  onChanged: () => void;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}): ReactElement {
  const { message } = App.useApp();
  const run = async (kind: 'start' | 'stop' | 'restart') => {
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/${kind}`, { method: 'POST' });
      message.success(`${kind} requested.`);
      props.onChanged();
      props.connection.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <AsyncBoundary state={props.connection}>
      {(data) => (
        <Space direction="vertical" size="large" className="full-width">
          <Space wrap>
            <Select
              value={props.selectedEnvFile}
              style={{ minWidth: 280 }}
              options={props.profiles.map((profile) => ({ value: profile.envFile, label: profileLabel(profile) }))}
              onChange={props.onSelectProfile}
            />
            <Button type="primary" icon={<Play size={15} />} onClick={() => void run('start')}>Start</Button>
            <Button icon={<Square size={15} />} onClick={() => void run('stop')}>Stop</Button>
            <Button icon={<RefreshCw size={15} />} onClick={() => void run('restart')}>Restart</Button>
            <Button onClick={() => void props.runAction({
              actionId: 'whatsapp.pairing.request',
              body: { envFile: props.profile.envFile },
              successMessage: 'Pairing code requested.',
              onSuccess: props.connection.reload
            })}>Request pairing code</Button>
          </Space>
          <SessionStatusPanel session={data.whatsappSession} />
          <Descriptions bordered size="small" column={1}>
            <Descriptions.Item label="Runtime"><StatusTag value={data.runtimeStatus?.state ?? 'unknown'} /></Descriptions.Item>
            <Descriptions.Item label="Ready"><StatusTag value={data.runtimeStatus?.whatsappReady ? 'ready' : 'not ready'} /></Descriptions.Item>
            <Descriptions.Item label="Bot WID">{data.runtimeStatus?.botWid ?? 'Unset'}</Descriptions.Item>
            <Descriptions.Item label="Pairing code">{data.runtimeStatus?.pairingCode?.code ?? 'Unset'}</Descriptions.Item>
            <Descriptions.Item label="Pairing code expires">{data.runtimeStatus?.pairingCode?.expiresAt ?? 'Unset'}</Descriptions.Item>
          </Descriptions>
          {data.runtimeStatus?.qrCode?.matrix?.length ? <QrMatrixCanvas matrix={data.runtimeStatus.qrCode.matrix} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No QR from runtime" />}
          {data.runtimeStatusError ? <JsonDeveloperPanel title="Runtime Error" value={data.runtimeStatusError} defaultOpen /> : null}
        </Space>
      )}
    </AsyncBoundary>
  );
}

function CreateBotAccountDrawer(props: {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  return (
    <Drawer title="Create Bot Account" open={props.open} onClose={props.onClose} width={520} destroyOnClose>
      <Form
        layout="vertical"
        initialValues={{ botAccountId: '', botAccountDisplayName: '' }}
        onFinish={async (values) => {
          try {
            await api('/api/v1/profiles/accounts', {
              method: 'POST',
              bodyJson: values
            });
            message.success('Account created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="botAccountId" label="Bot account ID" rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item name="botAccountDisplayName" label="Account display name"><Input /></Form.Item>
        <Button type="primary" htmlType="submit">Create account</Button>
      </Form>
    </Drawer>
  );
}

function CreateProfileTemplateDrawer(props: {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  return (
    <Drawer title="Create Reusable Bot Profile" open={props.open} onClose={props.onClose} width={520} destroyOnClose>
      <Form
        layout="vertical"
        initialValues={{ botProfileId: '', botProfileDisplayName: '' }}
        onFinish={async (values) => {
          try {
            await api('/api/v1/profiles/templates', {
              method: 'POST',
              bodyJson: values
            });
            message.success('Reusable profile created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="botProfileId" label="Reusable profile ID" rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item name="botProfileDisplayName" label="Reusable profile display name"><Input /></Form.Item>
        <Button type="primary" htmlType="submit">Create profile</Button>
      </Form>
    </Drawer>
  );
}

function AttachProfileDrawer(props: {
  account: BotAccountGroup;
  profileTemplates: BotProfileTemplateSummary[];
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const hasProfiles = props.profileTemplates.length > 0;
  return (
    <Drawer title="Attach Profile" open={props.open} onClose={props.onClose} width={640} destroyOnClose>
      <Form
        layout="vertical"
        initialValues={{
          botAccountId: props.account.botAccountId,
          botProfileId: props.profileTemplates[0]?.botProfileId,
          appPort: 3200,
          settings: {
            enableWhatsappRuntime: true,
            startOnOperatorConsoleBoot: true,
            waLinkMethod: 'qr',
            waPairingCodeIntervalMs: 60000,
            waPairingCodeShowNotification: true
          }
        }}
        onFinish={async (values) => {
          try {
            await api('/api/v1/profiles', {
              method: 'POST',
              bodyJson: {
                ...values,
                botAccountId: props.account.botAccountId,
                settings: {
                  ...values.settings,
                  waLinkMethod: 'qr'
                }
              }
            });
            message.success('Profile attached.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Bot account">{props.account.botAccountDisplayName ?? props.account.botAccountId}</Descriptions.Item>
        </Descriptions>
        {!hasProfiles ? (
          <Alert
            type="info"
            showIcon
            message="Create a reusable bot profile before attaching one to this account."
          />
        ) : null}
        <Form.Item name="botProfileId" label="Reusable bot profile" rules={[{ required: true }]}>
          <Select
            showSearch
            disabled={!hasProfiles}
            placeholder="Select a reusable profile"
            options={props.profileTemplates.map((profile) => ({
              value: profile.botProfileId,
              label: `${profile.botProfileDisplayName ?? profile.botProfileId} (${profile.bindingCount} binding${profile.bindingCount === 1 ? '' : 's'})`
            }))}
            optionFilterProp="label"
          />
        </Form.Item>
        <Form.Item name="botBindingId" label="Binding ID"><Input /></Form.Item>
        <Form.Item name="botBindingDisplayName" label="Binding display name"><Input /></Form.Item>
        <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
        <Form.Item name={['settings', 'enableWhatsappRuntime']} label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name={['settings', 'startOnOperatorConsoleBoot']} label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name={['settings', 'waPairingPhoneNumber']} label="Pairing phone number"><Input /></Form.Item>
        <Form.Item name={['settings', 'waPairingCodeIntervalMs']} label="Pairing interval ms"><InputNumber min={1000} className="full-width" /></Form.Item>
        <Form.Item name={['settings', 'waPairingCodeShowNotification']} label="Show pairing notification" valuePropName="checked"><Switch /></Form.Item>
        <Button type="primary" htmlType="submit" disabled={!hasProfiles}>Attach profile</Button>
      </Form>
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
        botBindingDisplayName: props.profile.botBindingDisplayName ?? '',
        botProfileDisplayName: props.profile.botProfileDisplayName ?? ''
      }}
      onFinish={async (values) => {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/names`, {
            method: 'PATCH',
            bodyJson: {
              botAccountDisplayName: values.botAccountDisplayName || null,
              botBindingDisplayName: values.botBindingDisplayName || null,
              botProfileDisplayName: values.botProfileDisplayName || null
            }
          });
          message.success('Names saved.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Form.Item name="botAccountDisplayName" label="Account display name"><Input /></Form.Item>
      <Form.Item name="botBindingDisplayName" label="Binding display name"><Input /></Form.Item>
      <Form.Item name="botProfileDisplayName" label="Reusable profile display name"><Input /></Form.Item>
      <Button type="primary" htmlType="submit">Save names</Button>
    </Form>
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
          await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/settings`, {
            method: 'POST',
            bodyJson: {
              ...props.profile.settings,
              ...values,
              waLinkMethod: 'qr'
            }
          });
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Form.Item name="enableWhatsappRuntime" label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="startOnOperatorConsoleBoot" label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="waPairingPhoneNumber" label="Pairing phone number"><Input /></Form.Item>
      <Form.Item name="waPairingCodeIntervalMs" label="Pairing interval ms"><InputNumber min={1000} /></Form.Item>
      <Form.Item name="waPairingCodeShowNotification" label="Show pairing notification" valuePropName="checked"><Switch /></Form.Item>
    </Form>
  );
}

function DangerZone(props: {
  profile: BotProfileState;
  onChanged: () => void;
  onClose: () => void;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
  connectionReload: () => void;
}): ReactElement {
  const { message } = App.useApp();
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert type="warning" showIcon message="Dangerous account and profile operations" />
      <Space wrap>
        <Button danger icon={<Unlink size={15} />} onClick={() => void props.runAction({
          actionId: 'whatsapp.session.unpair',
          body: { envFile: props.profile.envFile },
          confirm: true,
          confirmTitle: 'Unpair WhatsApp',
          confirmContent: `Unpair WhatsApp session for account ${props.profile.botAccountId}?`,
          successMessage: 'WhatsApp session unpaired.',
          onSuccess: props.connectionReload
        })}>Unpair WhatsApp</Button>
        <Button danger icon={<Trash2 size={15} />} onClick={async () => {
          try {
            await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}`, { method: 'DELETE' });
            message.success('Profile deleted.');
            props.onChanged();
            props.onClose();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}>Delete selected profile</Button>
      </Space>
    </Space>
  );
}

function SessionStatusPanel(props: { session: WhatsappSessionState | undefined }): ReactElement | null {
  const session = props.session;
  if (!session) return null;
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {session.migrationRequired ? <Alert type="warning" showIcon message={session.message ?? 'WhatsApp session storage needs migration.'} /> : null}
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Session owner">Bot account</Descriptions.Item>
        <Descriptions.Item label="Auth strategy">{session.authStrategy}</Descriptions.Item>
        <Descriptions.Item label="Auth client ID">{session.clientId}</Descriptions.Item>
        <Descriptions.Item label="Storage scope"><StatusTag value={session.storageScope} /></Descriptions.Item>
        <Descriptions.Item label="LocalAuth path">{session.localAuthPath ?? 'RemoteAuth'}</Descriptions.Item>
        <Descriptions.Item label="Recommended path">{session.recommendedLocalAuthPath ?? 'RemoteAuth'}</Descriptions.Item>
      </Descriptions>
      {session.message && !session.migrationRequired ? <Typography.Text type="secondary">{session.message}</Typography.Text> : null}
    </Space>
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

function botAccountGroups(profiles: BotProfileState[], accounts: BotAccountSummary[]): BotAccountGroup[] {
  const groups = new Map<string, BotAccountGroup>();
  for (const account of accounts) {
    groups.set(account.botAccountId, {
      id: account.botAccountId,
      botAccountId: account.botAccountId,
      botAccountDisplayName: account.botAccountDisplayName,
      boundWid: account.botAccountBoundWid,
      firstSeenAt: account.botAccountFirstSeenAt,
      lastReadyAt: account.botAccountLastReadyAt,
      profileCount: 0,
      runningProfiles: 0,
      enabledProfiles: 0,
      profiles: []
    });
  }
  for (const profile of profiles) {
    const id = profile.botAccountId || profile.envFile;
    const group = groups.get(id) ?? {
      id,
      botAccountId: id,
      botAccountDisplayName: profile.botAccountDisplayName,
      boundWid: profile.botAccountBoundWid,
      firstSeenAt: profile.botAccountFirstSeenAt,
      lastReadyAt: profile.botAccountLastReadyAt,
      profileCount: 0,
      runningProfiles: 0,
      enabledProfiles: 0,
      profiles: []
    };
    group.botAccountDisplayName = group.botAccountDisplayName ?? profile.botAccountDisplayName;
    group.boundWid = group.boundWid ?? profile.botAccountBoundWid;
    group.firstSeenAt = group.firstSeenAt ?? profile.botAccountFirstSeenAt;
    group.lastReadyAt = latestTimestamp(group.lastReadyAt, profile.botAccountLastReadyAt);
    group.profileCount += 1;
    group.runningProfiles += profile.bot.running ? 1 : 0;
    group.enabledProfiles += profile.settings.enableWhatsappRuntime ? 1 : 0;
    group.profiles.push(profile);
    groups.set(id, group);
  }
  return [...groups.values()];
}

function latestTimestamp(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return right > left ? right : left;
}

function profileLabel(profile: BotProfileState): string {
  return [profile.botBindingDisplayName ?? profile.botProfileDisplayName ?? profile.botProfileId, profile.envFile].filter(Boolean).join(' / ');
}

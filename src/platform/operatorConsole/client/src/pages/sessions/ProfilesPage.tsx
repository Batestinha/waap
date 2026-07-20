import type { ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Alert, Button, Card, Descriptions, Drawer, Empty, Form, Input, InputNumber, Select, Space, Switch, Tabs, Tooltip, Typography } from 'antd';
import { Play, Plus, RefreshCw, RotateCw, ShieldAlert, Square, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StringListInput } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { EntityRail, EntityWorkspace, WorkbenchLayout, WorkspaceStack } from '../../components/WorkbenchLayout';
import { asRecord, stringValue } from '../../components/value';
import type {
  WhatsAppSessionSummary,
  BotProfileDetail,
  BotProfileState,
  BotProfileTemplateSummary,
  LauncherState,
  LinkableTransportProviderId,
  TransportProviderStatus,
  TransportProviderMetadata,
  TransportStatusSnapshot,
  WhatsAppAccountRouteState,
  WhatsAppSessionProviderLinkState,
  WhatsAppSessionLinkState,
  WhatsappConnectionState,
  WhatsappSessionState
} from '../../types';
import { api, errorMessage } from '../../api/client';

interface WhatsAppSessionGroup {
  id: string;
  whatsAppAccountId: string | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppSessionId: string;
  whatsAppSessionDisplayName: string | null;
  wid: string | null;
  state: string | null;
  lastReadyAt: string | null;
  sessionCount: number;
  profileCount: number;
  runningProfiles: number;
  enabledProfiles: number;
  sessions: WhatsAppSessionSummary[];
  profiles: BotProfileState[];
}

type SocketTransportProviderId = string;

const DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID = 'whatsmeow';
const TRANSPORT_LIFECYCLE_METHOD_NAMES = new Set(['start', 'stop']);

export function ProfilesPage(props: RoutedPageProps): ReactElement {
  const { message, modal } = App.useApp();
  const state = usePageData<LauncherState>('/api/v1/profiles', props.refreshKey, props.onAuthLost);
  const mode = sessionProfileMode(props.page.rendererOptions);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [sessionWorkspaceTab, setSessionWorkspaceTab] = useState('overview');
  const [createSessionOpen, setCreateSessionOpen] = useState(false);
  const [createProfileTemplateOpen, setCreateProfileTemplateOpen] = useState(false);
  const deleteProfileTemplate = (profile: BotProfileTemplateSummary) => {
    const bindingText = `${profile.bindingCount} bot${profile.bindingCount === 1 ? '' : 's'}`;
    modal.confirm({
      title: 'Delete bot preset',
      content: `Unbind and delete ${profile.botProfileDisplayName ?? profile.botProfileId}? This deletes the preset and ${bindingText}. Stop any running bots first.`,
      okText: 'Unbind and delete preset',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/templates/${encodeURIComponent(profile.botProfileId)}`, { method: 'DELETE' });
          message.success('Bot preset deleted.');
          state.reload();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const sessions = whatsAppSessionGroups(data.profiles, data.sessions ?? []);
        const selectedSession = sessions.find((session) => session.id === selectedSessionId) ?? sessions[0] ?? null;
        const profileTemplates = data.profileTemplates ?? [];
        const selectedProfileTemplate = profileTemplates.find((profile) => profile.botProfileId === selectedProfileId) ?? profileTemplates[0] ?? null;
        return (
          <>
            <WorkspaceStack>
              {mode === 'sessions' ? (
                <WorkbenchLayout
                  rail={(
                    <EntityRail
                      title="WhatsApp Accounts"
                      extra={<Button icon={<Plus size={15} />} onClick={() => setCreateSessionOpen(true)}>Link WhatsApp Account</Button>}
                    >
	                      <ResourceList
	                        rows={sessions}
	                        preferredColumns={['whatsAppAccountDisplayName', 'whatsAppAccountWid', 'sessionCount', 'profileCount', 'runningProfiles', 'enabledProfiles', 'lastReadyAt']}
	                        hiddenColumns={['id', 'profiles', 'sessions', 'whatsAppAccountId', 'whatsAppSessionId', 'whatsAppSessionDisplayName', 'wid', 'state']}
	                        onInspect={(row) => {
	                          setSelectedSessionId(stringValue(asRecord(row).id));
	                          setSessionWorkspaceTab('overview');
	                        }}
                        actions={(row) => <StatusTag value={Number(asRecord(row).runningProfiles ?? 0) > 0 ? 'running' : 'stopped'} />}
                      />
                    </EntityRail>
                  )}
                  workspace={(
                    <SessionWorkspace
                      account={selectedSession}
                      allProfiles={data.profiles}
                      profileTemplates={profileTemplates}
                      transportProviders={data.transportProviders ?? defaultTransportProviders()}
                      activeTab={sessionWorkspaceTab}
                      onTabChange={setSessionWorkspaceTab}
                      onClose={() => {
                        setSelectedSessionId('');
                        setSessionWorkspaceTab('overview');
                      }}
                      onChanged={state.reload}
                      refreshKey={props.refreshKey}
                      onAuthLost={props.onAuthLost}
                    />
                  )}
                />
              ) : null}
              {mode === 'profiles' ? (
                <WorkbenchLayout
                  rail={(
                    <EntityRail
                      title="Bot Presets"
                      extra={<Button icon={<Plus size={15} />} onClick={() => setCreateProfileTemplateOpen(true)}>New preset</Button>}
                    >
                      <ResourceList
                        rows={profileTemplates}
                        preferredColumns={['botProfileDisplayName', 'botProfileId', 'bindingCount']}
                        onInspect={(row) => setSelectedProfileId(stringValue(asRecord(row).botProfileId))}
                        actions={(row) => {
                          const record = asRecord(row);
                          const profile: BotProfileTemplateSummary = {
                            botProfileId: stringValue(record.botProfileId),
                            botProfileDisplayName: record.botProfileDisplayName === null || record.botProfileDisplayName === undefined
                              ? null
                              : String(record.botProfileDisplayName),
                            bindingCount: Number(record.bindingCount ?? 0)
                          };
                          return (
                            <Tooltip title="Unbind bots and delete preset">
                              <Button
                                danger
                                type="text"
                                size="small"
                                icon={<Trash2 size={15} />}
                                aria-label="Unbind and delete preset"
                                onClick={() => deleteProfileTemplate(profile)}
                              />
                            </Tooltip>
                          );
                        }}
                      />
                    </EntityRail>
                  )}
                  workspace={(
                    <BotProfileWorkspace
                      botProfileId={selectedProfileTemplate?.botProfileId ?? ''}
                      sessions={data.sessions ?? []}
                      profiles={data.profiles}
                      transportProviders={data.transportProviders ?? defaultTransportProviders()}
                      onDeleted={() => setSelectedProfileId('')}
                      onChanged={state.reload}
                      refreshKey={props.refreshKey}
                      onAuthLost={props.onAuthLost}
                    />
                  )}
                />
              ) : null}
              <Card title="Launcher Logs">
                <pre className="log-block">{data.launcher.logs || 'No launcher logs.'}</pre>
              </Card>
            </WorkspaceStack>
            <LinkNewWhatsAppSessionDrawer
              open={createSessionOpen}
              onClose={() => setCreateSessionOpen(false)}
              onCreated={(sessionId) => {
                setCreateSessionOpen(false);
                setSelectedSessionId(sessionId);
                setSessionWorkspaceTab('linking');
                state.reload();
              }}
            />
            <CreateProfileTemplateDrawer
              open={createProfileTemplateOpen}
              sessions={data.sessions ?? []}
              profiles={data.profiles}
              transportProviders={data.transportProviders ?? defaultTransportProviders()}
              onClose={() => setCreateProfileTemplateOpen(false)}
              onCreated={() => {
                setCreateProfileTemplateOpen(false);
                state.reload();
              }}
            />
          </>
        );
      }}
    </AsyncBoundary>
  );
}

function sessionProfileMode(options: Record<string, unknown> | undefined): 'sessions' | 'profiles' {
  return options?.mode === 'profiles' ? 'profiles' : 'sessions';
}

function BotProfileWorkspace(props: {
  botProfileId: string;
  sessions: WhatsAppSessionSummary[];
  profiles: BotProfileState[];
  transportProviders: TransportProviderMetadata[];
  onDeleted: () => void;
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement | null {
  const detailState = useOptionalPageData<BotProfileDetail>(
    props.botProfileId ? `/api/v1/profiles/templates/${encodeURIComponent(props.botProfileId)}` : null,
    props.refreshKey,
    props.onAuthLost
  );
  const [attachSession, setAttachSession] = useState<WhatsAppSessionSummary | null>(null);
  const reload = () => {
    detailState.reload();
    props.onChanged();
  };

  if (!props.botProfileId) {
    return (
      <EntityWorkspace
        title="Bot Preset"
        emptyDescription="Select a bot preset to manage shared config."
      />
    );
  }

  return (
    <>
      <EntityWorkspace
        title={props.botProfileId || 'Bot Preset'}
        emptyDescription="Select a bot preset to manage shared config."
      >
        <AsyncBoundary state={detailState}>
          {(detail) => (
            <Tabs
              items={[
                {
                  key: 'overview',
                  label: 'Overview',
                  children: <BotProfileOverview detail={detail} />
                },
                {
                  key: 'config',
                  label: 'Configuration',
                  children: <BotProfileConfigForm detail={detail} transportProviders={props.transportProviders} onChanged={reload} />
                },
                {
                  key: 'sessions',
                  label: 'Bots',
                  children: (
                    <BotProfileSessionsPanel
                      detail={detail}
                      onAttach={setAttachSession}
                      onChanged={reload}
                    />
                  )
                },
                {
                  key: 'danger',
                  label: 'Danger Zone',
                  children: (
                    <BotProfileDangerZone
                      profile={detail.profile}
                      onChanged={() => {
                        reload();
                        props.onDeleted();
                      }}
                    />
                  )
                }
              ]}
            />
          )}
        </AsyncBoundary>
      </EntityWorkspace>
      <AttachSessionToProfileDrawer
        profile={detailState.data ?? null}
        account={attachSession}
        profiles={props.profiles}
        transportProviders={props.transportProviders}
        open={Boolean(attachSession)}
        onClose={() => setAttachSession(null)}
        onCreated={() => {
          setAttachSession(null);
          reload();
        }}
      />
    </>
  );
}

function BotProfileOverview(props: { detail: BotProfileDetail }): ReactElement {
  const { profile, attachedProfiles, availableSessions } = props.detail;
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert
        type="info"
        showIcon
        message="Bot preset config is shared by every attached bot."
      />
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Preset">{profile.botProfileDisplayName ?? profile.botProfileId}</Descriptions.Item>
        <Descriptions.Item label="Preset ID">{profile.botProfileId}</Descriptions.Item>
        <Descriptions.Item label="Attached bots">{attachedProfiles.length}</Descriptions.Item>
        <Descriptions.Item label="Available accounts">{availableSessions.length}</Descriptions.Item>
      </Descriptions>
    </Space>
  );
}

function BotProfileConfigForm(props: { detail: BotProfileDetail; transportProviders: TransportProviderMetadata[]; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  useEffect(() => {
    form.setFieldsValue({
      botProfileDisplayName: props.detail.config.botProfileDisplayName ?? '',
      settings: props.detail.config.settings
    });
  }, [form, props.detail]);
  return (
    <Form
      form={form}
      layout="vertical"
      onFinish={async (values) => {
        try {
          await api(`/api/v1/profiles/templates/${encodeURIComponent(props.detail.profile.botProfileId)}/config`, {
            method: 'PATCH',
            bodyJson: {
              botProfileDisplayName: values.botProfileDisplayName || null,
              settings: normalizedSharedSettings(values.settings)
            }
          });
          message.success('Bot preset config saved.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Alert
        type="warning"
        showIcon
        message="Changes apply to every bot using this preset."
      />
      <Form.Item name="botProfileDisplayName" label="Preset display name"><Input /></Form.Item>
      <SharedProfileSettingsFields transportProviders={props.transportProviders} />
      <Button type="primary" htmlType="submit">Save preset config</Button>
    </Form>
  );
}

function BotProfileSessionsPanel(props: {
  detail: BotProfileDetail;
  onAttach: (session: WhatsAppSessionSummary) => void;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const detach = (profile: BotProfileState) => {
    const sessionName = profile.whatsAppSessionDisplayName ?? profile.whatsAppSessionId;
    modal.confirm({
      title: profile.bot.running ? 'Stop and detach bot' : 'Detach bot',
      content: profile.bot.running
        ? `Detach ${sessionName} from ${props.detail.profile.botProfileDisplayName ?? props.detail.profile.botProfileId}? This bot is running, so the console will stop it before deleting it.`
        : `Detach ${sessionName} from ${props.detail.profile.botProfileDisplayName ?? props.detail.profile.botProfileId}? This deletes only the bot deployment.`,
      okText: profile.bot.running ? 'Stop and detach' : 'Detach bot',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}`, {
            method: 'DELETE',
            bodyJson: { stopRunningRuntime: profile.bot.running }
          });
          message.success('Bot detached from preset.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Attached Bots">
        <ResourceList
          rows={props.detail.attachedProfiles}
          preferredColumns={['whatsAppSessionDisplayName', 'whatsAppSessionId', 'whatsAppSessionWid', 'whatsAppSessionState', 'runtimeBindingDisplayName', 'runtimeBindingId', 'envFile', 'appPort']}
          hiddenColumns={['logs', 'settings', 'whatsappSession', 'runtimeStatus', 'runtimeStatusError']}
          actions={(row) => {
            const profile = row as BotProfileState;
            return (
              <Space size={4}>
                <StatusTag value={profile.bot.running ? 'running' : 'stopped'} />
                <Button danger size="small" onClick={() => detach(profile)}>{profile.bot.running ? 'Stop and detach' : 'Detach'}</Button>
              </Space>
            );
          }}
        />
        {!props.detail.attachedProfiles.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No bots use this preset" /> : null}
      </Card>
      <Card title="Available WhatsApp Accounts">
        <ResourceList
          rows={props.detail.availableSessions}
          preferredColumns={['whatsAppSessionDisplayName', 'whatsAppSessionId', 'whatsAppSessionWid', 'whatsAppSessionState', 'whatsAppSessionLastReadyAt']}
          actions={(row) => (
            <Button size="small" type="primary" onClick={() => props.onAttach(row as WhatsAppSessionSummary)}>Attach</Button>
          )}
        />
        {!props.detail.availableSessions.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No unattached WhatsApp accounts" /> : null}
      </Card>
    </Space>
  );
}

function BotProfileDangerZone(props: {
  profile: BotProfileTemplateSummary;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const deleteProfile = () => {
    const bindingText = `${props.profile.bindingCount} bot${props.profile.bindingCount === 1 ? '' : 's'}`;
    modal.confirm({
      title: 'Delete bot preset',
      content: `Unbind and delete ${props.profile.botProfileDisplayName ?? props.profile.botProfileId}? This deletes the preset and ${bindingText}. Stop any running bots first.`,
      okText: 'Unbind and delete preset',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/templates/${encodeURIComponent(props.profile.botProfileId)}`, { method: 'DELETE' });
          message.success('Bot preset deleted.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert type="warning" showIcon message="Deleting a bot preset removes the preset and its attached bots." />
      <Button danger icon={<Trash2 size={15} />} onClick={deleteProfile}>Unbind and delete preset</Button>
    </Space>
  );
}

function SessionWorkspace(props: {
  account: WhatsAppSessionGroup | null;
  allProfiles: BotProfileState[];
  profileTemplates: BotProfileTemplateSummary[];
  transportProviders: TransportProviderMetadata[];
  activeTab: string;
  onTabChange: (tab: string) => void;
  onClose: () => void;
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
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
  }, [account?.whatsAppSessionId]);

	  const linkState = useOptionalPageData<WhatsAppSessionLinkState>(
	    account ? `/api/v1/whatsapp-sessions/${encodeURIComponent(account.whatsAppSessionId)}/link` : null,
	    props.refreshKey,
    props.onAuthLost
  );

  if (!account) {
    return (
      <EntityWorkspace
        title="WhatsApp Account"
        emptyDescription="Select or link a WhatsApp account to manage its bot."
      />
    );
  }

  return (
    <>
	      <EntityWorkspace
	        title={account.whatsAppAccountDisplayName ?? account.whatsAppSessionDisplayName ?? account.whatsAppSessionId}
	        description={account.whatsAppAccountWid ?? account.wid ?? 'Not linked'}
	      >
        <Tabs
          activeKey={props.activeTab}
          onChange={props.onTabChange}
          items={[
            {
              key: 'overview',
              label: 'Overview',
              children: (
                <Space direction="vertical" size="large" className="full-width">
	                  <Descriptions bordered size="small" column={1}>
	                    <Descriptions.Item label="Account">{account.whatsAppAccountDisplayName ?? account.whatsAppSessionDisplayName ?? account.id}</Descriptions.Item>
	                    <Descriptions.Item label="Account ID">{account.whatsAppAccountId ?? 'Pending link'}</Descriptions.Item>
	                    <Descriptions.Item label="WhatsApp WID">{account.whatsAppAccountWid ?? account.wid ?? 'Not linked'}</Descriptions.Item>
	                    <Descriptions.Item label="Linked device sessions">{account.sessionCount}</Descriptions.Item>
	                    <Descriptions.Item label="Bots">{account.profileCount}</Descriptions.Item>
	                    <Descriptions.Item label="Running bots">{account.runningProfiles}</Descriptions.Item>
	                    <Descriptions.Item label="Last ready">{account.lastReadyAt ?? 'Never'}</Descriptions.Item>
	                  </Descriptions>
	                  <ResourceList
	                    rows={account.sessions}
	                    preferredColumns={['whatsAppSessionDisplayName', 'whatsAppSessionId', 'whatsAppSessionRole', 'whatsAppSessionState', 'whatsAppSessionLastReadyAt']}
	                    hiddenColumns={['whatsAppAccountId', 'whatsAppAccountDisplayName', 'whatsAppAccountWid']}
	                  />
	                  <SessionStatusPanel session={selectedProfile?.whatsappSession} />
	                </Space>
              )
            },
            {
              key: 'linking',
              label: 'WhatsApp Link',
              children: (
                <SessionLinkingPanel
                  account={account}
                  selectedProfile={selectedProfile}
                  transportProviders={props.transportProviders}
                  linkState={linkState}
                  refreshKey={props.refreshKey}
                  onAuthLost={props.onAuthLost}
                  onChanged={props.onChanged}
                />
	              )
	            },
	            {
	              key: 'routing',
	              label: 'Routing',
	              children: (
	                <AccountRoutingPanel
	                  account={account}
	                  profileTemplates={props.profileTemplates}
	                  refreshKey={props.refreshKey}
	                  onAuthLost={props.onAuthLost}
	                />
	              )
	            },
	            {
	              key: 'profiles',
              label: 'Bots',
              children: (
                <Space direction="vertical" size="large" className="full-width">
                  <Button icon={<Plus size={15} />} onClick={() => setCreateProfileOpen(true)}>Attach preset</Button>
                  <ResourceList
                    rows={account.profiles}
                    preferredColumns={['runtimeBindingDisplayName', 'runtimeBindingId', 'botProfileDisplayName', 'botProfileId', 'envFile', 'appPort', 'appBaseUrl']}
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
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No bot selected" />
            },
            {
              key: 'logs',
              label: 'Logs',
              children: <pre className="log-block">{selectedProfile?.logs || 'No bot logs.'}</pre>
            },
            {
              key: 'danger',
              label: 'Danger Zone',
              children: (
                <DangerZone
                  account={account}
                  profile={selectedProfile}
                  linkState={linkState.data}
                  onChanged={() => {
                    linkState.reload();
                    props.onChanged();
                  }}
                  onClose={props.onClose}
                />
              )
            }
          ]}
        />
      </EntityWorkspace>
      <AttachProfileDrawer
        account={account}
        profiles={props.allProfiles}
        profileTemplates={props.profileTemplates}
        transportProviders={props.transportProviders}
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

function SessionLinkingPanel(props: {
  account: WhatsAppSessionGroup;
  selectedProfile: BotProfileState | null;
  transportProviders: TransportProviderMetadata[];
  linkState: AsyncState<WhatsAppSessionLinkState>;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [featureSetupOpen, setFeatureSetupOpen] = useState<Record<string, boolean>>({});
  const selectedProfilePrimaryProviderId = primarySocketProviderId(props.selectedProfile);
  const [primaryProviderDraft, setPrimaryProviderDraft] = useState(selectedProfilePrimaryProviderId);
  const runtimeConnection = useOptionalPageData<WhatsappConnectionState>(
    props.selectedProfile ? `/api/v1/profiles/${encodeURIComponent(props.selectedProfile.envFile)}/whatsapp-connection` : null,
    props.refreshKey,
    props.onAuthLost
  );

  useEffect(() => {
    const active = props.linkState.data?.session?.active;
    if (!active) return;
    const timer = window.setInterval(() => props.linkState.reload(), 2500);
    return () => window.clearInterval(timer);
  }, [props.linkState, props.linkState.data?.session?.active]);

  useEffect(() => {
    setFeatureSetupOpen({});
  }, [props.account.whatsAppSessionId]);

  useEffect(() => {
    setPrimaryProviderDraft(selectedProfilePrimaryProviderId);
  }, [props.selectedProfile?.envFile, selectedProfilePrimaryProviderId]);

  useEffect(() => {
    if (!props.selectedProfile?.bot.running) {
      return;
    }
    const timer = window.setInterval(() => runtimeConnection.reload(), 5000);
    return () => window.clearInterval(timer);
  }, [runtimeConnection, props.selectedProfile?.bot.running]);

  const refresh = () => {
    props.linkState.reload();
    runtimeConnection.reload();
    props.onChanged();
  };

  const runtimeBridgeAvailable = Boolean(
    props.selectedProfile?.bot.running &&
    runtimeConnection.data?.bridge.liveWhatsappActionsAvailable
  );
  const runtimeBridgeChecking = Boolean(props.selectedProfile?.bot.running && runtimeConnection.loading && !runtimeConnection.data);
  const primaryProviderId = normalizeProviderId(primaryProviderDraft, selectedProfilePrimaryProviderId);
  const primaryProviderLabel = transportProviderLabel(primaryProviderId, props.transportProviders);
  const isPrimaryProvider = (providerId: LinkableTransportProviderId) => providerId === primaryProviderId;

  const savePrimaryProvider = async (providerId: string) => {
    if (!props.selectedProfile) {
      return;
    }
    const normalizedProviderId = normalizeProviderId(providerId);
    setPrimaryProviderDraft(normalizedProviderId);
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(props.selectedProfile.envFile)}/settings`, {
        method: 'POST',
        bodyJson: {
          ...props.selectedProfile.settings,
          waPrimaryTransportProvider: normalizedProviderId,
          waLinkMethod: 'qr'
        }
      });
      message.success(`Primary provider set to ${transportProviderLabel(normalizedProviderId, props.transportProviders)}.`);
      props.linkState.reload();
      runtimeConnection.reload();
      props.onChanged();
    } catch (error) {
      setPrimaryProviderDraft(selectedProfilePrimaryProviderId);
      message.error(errorMessage(error));
    }
  };

  const confirmExternalLinkerRuntimeStop = (providerId: LinkableTransportProviderId, action: string): Promise<boolean> => new Promise((resolve) => {
    const reason = isPrimaryProvider(providerId)
      ? 'Primary account linking starts a separate linker process that owns the WhatsApp credentials until login completes.'
      : `${transportProviderLabel(providerId, props.transportProviders)} setup starts a separate feature-provider client until login completes.`;
    const botText = props.account.runningProfiles === 1 ? 'running bot' : 'running bots';
    modal.confirm({
      title: `Stop ${botText} for ${action}?`,
      content: `${reason} The ${botText} for this account will be stopped first.`,
      okText: `Stop and ${action}`,
      okButtonProps: { danger: true },
      onOk: () => resolve(true),
      onCancel: () => resolve(false)
    });
  });

  const startProviderLinkRequest = async (providerId: LinkableTransportProviderId, stopRunningRuntime: boolean) => {
    try {
      await api('/api/v1/whatsapp-sessions/' + encodeURIComponent(props.account.whatsAppSessionId) + '/link', {
        method: 'POST',
        bodyJson: {
          providerId,
          primaryProviderId,
          ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
        }
      });
      message.success(`${transportProviderLabel(providerId, props.transportProviders)} link started.`);
      refresh();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const startProviderLink = async (providerId: LinkableTransportProviderId) => {
    if (!isPrimaryProvider(providerId) && props.selectedProfile?.bot.running) {
      if (runtimeBridgeChecking) {
        message.info('Runtime bridge status is still loading.');
        return;
      }
      if (runtimeBridgeAvailable && props.selectedProfile) {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(props.selectedProfile.envFile)}/transport/${encodeURIComponent(providerId)}/qr`, {
            method: 'POST'
          });
          message.success(`${transportProviderLabel(providerId, props.transportProviders)} QR setup started.`);
          refresh();
        } catch (error) {
          message.error(errorMessage(error));
        }
        return;
      }
    }
    if (props.account.runningProfiles > 0) {
      if (await confirmExternalLinkerRuntimeStop(providerId, 'start linking')) {
        await startProviderLinkRequest(providerId, true);
      }
      return;
    }
    await startProviderLinkRequest(providerId, false);
  };

  const cancelLinking = async () => {
    try {
      await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/link`, { method: 'DELETE' });
      message.success('WhatsApp linking canceled.');
      refresh();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const requestProviderPairingCode = async (
    providerId: LinkableTransportProviderId,
    phoneNumber: string,
    sessionActive: boolean
  ): Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void> => {
    if (runtimeBridgeChecking) {
      message.info('Runtime bridge status is still loading.');
      return { canceled: true };
    }
    if (runtimeBridgeAvailable && props.selectedProfile) {
      const result = await api<{ result?: { code?: string | undefined } }>(
        `/api/v1/profiles/${encodeURIComponent(props.selectedProfile.envFile)}/transport/${encodeURIComponent(providerId)}/pairing-code`,
        {
          method: 'POST',
          bodyJson: { phoneNumber }
        }
      );
      runtimeConnection.reload();
      props.linkState.reload();
      return { code: result.result?.code };
    }

    let stopRunningRuntime = false;
    if (!sessionActive && props.account.runningProfiles > 0) {
      stopRunningRuntime = await confirmExternalLinkerRuntimeStop(providerId, 'request a pairing code');
      if (!stopRunningRuntime) {
        return { canceled: true };
      }
    }
    await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/pairing-code`, {
      method: 'POST',
      bodyJson: {
        providerId,
        primaryProviderId,
        phoneNumber,
        ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
      }
    });
    props.linkState.reload();
    return {};
  };

  const unlinkProvider = (providerId: LinkableTransportProviderId) => {
    const providerLabel = transportProviderLabel(providerId, props.transportProviders);
    const usesRuntime = runtimeBridgeAvailable && Boolean(props.selectedProfile);
    const isPrimary = isPrimaryProvider(providerId);
    const externalStopText = props.account.runningProfiles > 0
      ? ` The ${props.account.runningProfiles === 1 ? 'running bot' : 'running bots'} for this account will be stopped first because an external unlinker needs exclusive session ownership.`
      : '';
    modal.confirm({
      title: `Unlink ${providerLabel}?`,
      content: isPrimary
        ? usesRuntime
          ? `This asks the running bot runtime to log out the primary ${providerLabel} transport and clear the account WID.`
          : `This logs out the primary ${providerLabel} transport and clears the account WID.${externalStopText}`
        : usesRuntime
          ? `This asks the running bot runtime to log out only the ${providerLabel} feature provider. The primary ${primaryProviderLabel} transport remains linked.`
          : `This logs out only the ${providerLabel} feature provider. The primary ${primaryProviderLabel} transport remains linked.${externalStopText}`,
      okText: `Unlink ${providerLabel}`,
      okButtonProps: { danger: true },
      async onOk() {
        try {
          if (usesRuntime && props.selectedProfile) {
            await api(`/api/v1/profiles/${encodeURIComponent(props.selectedProfile.envFile)}/transport/${providerId}`, {
              method: 'DELETE',
              bodyJson: { confirm: true }
            });
            message.success(`${providerLabel} unlinked.`);
          } else {
            await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/providers/${providerId}`, {
              method: 'DELETE',
              bodyJson: { confirm: true, primaryProviderId, stopRunningRuntime: props.account.runningProfiles > 0 }
            });
            message.success(`${providerLabel} unlink requested.`);
          }
          refresh();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <AsyncBoundary state={props.linkState}>
      {(data) => {
        const providers = providerLinkRows(
          data.session,
          primaryProviderId,
          props.transportProviders,
          runtimeConnection.data?.runtimeStatus?.transport ?? null
        );
        const primaryProvider = providers.find((provider) => provider.providerId === primaryProviderId) ??
          decorateProviderRole(primaryProviderFallback(data.session, primaryProviderId, props.transportProviders), primaryProviderId, props.transportProviders);
        const featureProviders = providers.filter((provider) => provider.providerId !== primaryProvider.providerId && providerShouldRenderAsFeature(provider));
        const linked = primaryProvider.linked || Boolean(primaryProvider.userWid);
        const stale = !linked && isStaleLinkSession(data.session);
        const canCancel = data.session?.active && data.session.state !== 'UNLINKING';
        return (
          <Space direction="vertical" size="large" className="full-width whatsapp-link-panel">
            <RuntimeOwnershipNotice
              account={props.account}
              profile={props.selectedProfile}
              connection={runtimeConnection}
              runtimeBridgeAvailable={runtimeBridgeAvailable}
            />
            <PrimaryProviderRoutingPanel
              profile={props.selectedProfile}
              primaryProviderId={primaryProviderId}
              transportProviders={props.transportProviders}
              onChange={(providerId) => void savePrimaryProvider(providerId)}
            />
            <PrimaryWhatsAppLinkPanel
              session={data}
              provider={primaryProvider}
              transportProviders={props.transportProviders}
              stale={stale}
              canCancel={canCancel}
              onCancelLinking={cancelLinking}
              onRefresh={refresh}
              onStartLink={() => startProviderLink(primaryProvider.providerId)}
              onUnlinkProvider={() => unlinkProvider(primaryProvider.providerId)}
              onRequestPairingCode={(phoneNumber) => requestProviderPairingCode(primaryProvider.providerId, phoneNumber, data.session.active)}
            />
            {featureProviders.map((provider) => (
              <WebFeatureProviderPanel
                key={provider.providerId}
                session={data}
                provider={provider}
                transportProviders={props.transportProviders}
                stale={stale}
                setupOpen={featureSetupOpen[provider.providerId] === true}
                runtimeBridgeAvailable={runtimeBridgeAvailable}
                canCancel={canCancel}
                onOpenSetup={() => setFeatureSetupOpen((current) => ({ ...current, [provider.providerId]: true }))}
                onCloseSetup={() => setFeatureSetupOpen((current) => ({ ...current, [provider.providerId]: false }))}
                onCancelLinking={cancelLinking}
                onRefresh={refresh}
                onStartLink={() => startProviderLink(provider.providerId)}
                onUnlinkProvider={() => unlinkProvider(provider.providerId)}
                onRequestPairingCode={(phoneNumber) => requestProviderPairingCode(provider.providerId, phoneNumber, data.session.active)}
              />
            ))}
            {data.session?.lastError && !stale && !linked ? <Alert type="error" showIcon message={data.session.lastError} /> : null}
            <SelectedProfileLinkPanel
              profile={props.selectedProfile}
              connectionState={runtimeConnection}
              transportProviders={props.transportProviders}
              linkProviders={providers}
              onRuntimeAction={refresh}
              onChanged={props.onChanged}
            />
            <Card title="Linker Logs" size="small">
              <pre className="log-block">{data.session?.logs || 'No linker logs.'}</pre>
            </Card>
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

function PrimaryProviderRoutingPanel(props: {
  profile: BotProfileState | null;
  primaryProviderId: string;
  transportProviders: TransportProviderMetadata[];
  onChange: (providerId: string) => void;
}): ReactElement {
  return (
    <Card title="Provider Routing" size="small">
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Bot">{props.profile?.runtimeBindingDisplayName ?? props.profile?.runtimeBindingId ?? 'No bot attached'}</Descriptions.Item>
        <Descriptions.Item label="Primary socket provider">
          <Select
            className="full-width"
            disabled={!props.profile}
            showSearch
            optionFilterProp="label"
            value={props.primaryProviderId}
            options={primaryProviderOptions(props.transportProviders, props.primaryProviderId)}
            onChange={props.onChange}
          />
        </Descriptions.Item>
      </Descriptions>
    </Card>
  );
}

function RuntimeOwnershipNotice(props: {
  account: WhatsAppSessionGroup;
  profile: BotProfileState | null;
  connection: AsyncState<WhatsappConnectionState>;
  runtimeBridgeAvailable: boolean;
}): ReactElement {
  const running = props.account.runningProfiles > 0;
  const bridgeLabel = props.profile?.bot.running
    ? props.connection.loading && !props.connection.data
      ? 'checking'
      : props.runtimeBridgeAvailable
        ? 'available'
        : 'unavailable'
    : 'not running';
  return (
    <Descriptions bordered size="small" column={1}>
      <Descriptions.Item label="Bot runtime">
        <StatusTag value={running ? 'running' : 'stopped'} positive={['running']} negative={['stopped']} />
      </Descriptions.Item>
      <Descriptions.Item label="Runtime bridge">
        <StatusTag value={bridgeLabel} positive={['available']} negative={['unavailable']} />
      </Descriptions.Item>
      <Descriptions.Item label="Action path">
        {props.runtimeBridgeAvailable
          ? 'Running runtime handles supported pairing and unlink actions.'
          : running
            ? 'External linker actions require exclusive session ownership.'
            : 'External linker can own this session while the bot is stopped.'}
      </Descriptions.Item>
    </Descriptions>
  );
}

function PrimaryWhatsAppLinkPanel(props: {
  session: WhatsAppSessionLinkState;
  provider: WhatsAppSessionProviderLinkState;
  transportProviders: TransportProviderMetadata[];
  stale: boolean;
  canCancel: boolean;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onStartLink: () => Promise<void>;
  onUnlinkProvider: () => void;
  onRequestPairingCode: (phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}): ReactElement {
  const linked = providerIsConfirmedLinked(props.provider);
  const providerActive = props.provider.active;
  const providerWid = props.provider.userWid ?? props.session.session.wid;
  const providerLabel = transportProviderLabel(props.provider.providerId, props.transportProviders);
  return (
    <Card
      title={`${providerLabel} Primary Provider`}
      size="small"
      extra={<StatusTag value={providerStatusLabel(props.provider.status)} positive={['linked']} negative={['unlinked', 'unlinking']} />}
    >
      <Space direction="vertical" size="middle" className="full-width">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Provider status">{providerStatusLabel(props.provider.status)}</Descriptions.Item>
          <Descriptions.Item label="Role">primary</Descriptions.Item>
          <Descriptions.Item label="Account">{props.session.session.displayName ?? props.session.session.whatsAppSessionId}</Descriptions.Item>
          <Descriptions.Item label="WhatsApp WID">{linked && providerWid ? providerWid : 'Not linked'}</Descriptions.Item>
          <Descriptions.Item label="Last ready">{props.session.session.readyAt ?? 'Never'}</Descriptions.Item>
          {providerActive ? <Descriptions.Item label="Last QR">{props.session.session.lastQrAt ?? 'Unset'}</Descriptions.Item> : null}
        </Descriptions>
        {props.stale ? (
          <Alert
            type="warning"
            showIcon
            message="This account link is not running."
            description={props.session.session.lastError ?? 'Start linking again to request a fresh WhatsApp QR code.'}
          />
        ) : null}
        {props.provider.status === 'saved_credentials' && !linked ? (
          <Alert
            type="warning"
            showIcon
            message={`${providerLabel} has saved credentials but is not confirmed connected.`}
            description="The live runtime provider must be ready before this provider is treated as linked. Request a new pairing code to replace stale credentials."
          />
        ) : null}
        {linked && !providerActive ? (
          <>
            <Alert type="success" showIcon message="Primary WhatsApp account is linked." />
            <Space wrap>
              <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
              {props.provider.canUnlink ? (
                <Button danger icon={<ShieldAlert size={15} />} onClick={props.onUnlinkProvider}>Unlink account</Button>
              ) : null}
            </Space>
          </>
        ) : null}
        {!linked && !providerActive ? (
          <Space wrap>
            {props.provider.canLink ? (
              <Button type="primary" icon={<Play size={15} />} onClick={() => void props.onStartLink()}>Start linking</Button>
            ) : null}
            <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
          </Space>
        ) : null}
        {providerActive ? (
          <ActiveLinkingPanel
            title="Primary account linking"
            provider={props.provider}
            qrCode={qrCodeForProvider(props.session.session.qrCode, props.provider.providerId)}
            pairingCode={pairingCodeForProvider(props.session.session.pairingCode, props.provider.providerId)}
            stale={props.stale}
            canCancel={props.canCancel}
            qrEmptyDescription="Waiting for WhatsApp QR update"
            successMessage={`${providerLabel} pairing code requested.`}
            onCancelLinking={props.onCancelLinking}
            onRefresh={props.onRefresh}
            onRequestPairingCode={props.onRequestPairingCode}
          />
        ) : null}
      </Space>
    </Card>
  );
}

function WebFeatureProviderPanel(props: {
  session: WhatsAppSessionLinkState;
  provider: WhatsAppSessionProviderLinkState;
  transportProviders: TransportProviderMetadata[];
  stale: boolean;
  setupOpen: boolean;
  runtimeBridgeAvailable: boolean;
  canCancel: boolean;
  onOpenSetup: () => void;
  onCloseSetup: () => void;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onStartLink: () => Promise<void>;
  onUnlinkProvider: () => void;
  onRequestPairingCode: (phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}): ReactElement {
  const provider = props.provider;
  const providerLabel = transportProviderLabel(provider.providerId, props.transportProviders);
  const effectiveFeatures = provider.effectiveFeatures ?? [];
  const setupQrCode = qrCodeForProvider(props.session.session.qrCode, provider.providerId);
  return (
    <Card
      title={`${providerLabel} Feature Provider`}
      size="small"
      extra={<StatusTag value={providerStatusLabel(provider.status)} positive={['linked', 'on demand']} negative={['unlinked', 'unlinking']} />}
    >
      <Space direction="vertical" size="middle" className="full-width">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Provider status">{providerStatusLabel(provider.status)}</Descriptions.Item>
          <Descriptions.Item label="Routing features">{featureListLabel(effectiveFeatures)}</Descriptions.Item>
          {provider.userWid ? <Descriptions.Item label="WhatsApp WID"><Typography.Text copyable>{provider.userWid}</Typography.Text></Descriptions.Item> : null}
          {provider.authPath ? <Descriptions.Item label="Credential path"><Typography.Text copyable>{provider.authPath}</Typography.Text></Descriptions.Item> : null}
          {provider.message ? <Descriptions.Item label="Detail">{provider.message}</Descriptions.Item> : null}
        </Descriptions>
        {provider.status === 'saved_credentials' && !provider.linked ? (
          <Alert
            type="warning"
            showIcon
            message={`${providerLabel} has saved credentials but is not confirmed connected.`}
            description="The live runtime provider must be ready before this provider is treated as linked. Request a new pairing code to replace stale credentials."
          />
        ) : null}
        {provider.linked && !provider.active ? (
          <Space wrap>
            <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
            {provider.canUnlink ? (
              <Button danger icon={<ShieldAlert size={15} />} onClick={props.onUnlinkProvider}>Unlink provider</Button>
            ) : null}
          </Space>
        ) : null}
        {!provider.linked && !provider.active && !props.setupOpen ? (
          <Space wrap>
            <Button icon={<Play size={15} />} onClick={props.onOpenSetup}>Set up {providerLabel}</Button>
            <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
          </Space>
        ) : null}
        {!provider.linked && !provider.active && props.setupOpen ? (
          <Space direction="vertical" size="middle" className="full-width">
            <div className="provider-link-qr">
              {setupQrCode?.matrix?.length && !props.stale
                ? <QrMatrixCanvas matrix={setupQrCode.matrix} />
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Waiting for WhatsApp QR update" />}
            </div>
            <PairingCodeRequestForm
              id={`session:${props.session.session.whatsAppSessionId}:${provider.providerId}:setup`}
              pairingCode={pairingCodeForProvider(props.session.session.pairingCode, provider.providerId)}
              successMessage={`${transportProviderLabel(provider.providerId, props.transportProviders)} pairing code requested.`}
              onRequestPairingCode={props.onRequestPairingCode}
            />
            <Space wrap>
              {provider.canLink ? (
                <Button icon={<Play size={15} />} onClick={() => void props.onStartLink()}>
                  {props.runtimeBridgeAvailable ? 'Start QR setup' : 'Start linking'}
                </Button>
              ) : null}
              <Button onClick={props.onCloseSetup}>Cancel setup</Button>
            </Space>
          </Space>
        ) : null}
        {provider.active ? (
          <ActiveLinkingPanel
            title={`${providerLabel} feature-provider linking`}
            provider={provider}
            qrCode={qrCodeForProvider(props.session.session.qrCode, provider.providerId)}
            pairingCode={pairingCodeForProvider(props.session.session.pairingCode, provider.providerId)}
            stale={props.stale}
            canCancel={props.canCancel}
            qrEmptyDescription="Waiting for WhatsApp QR update"
            successMessage={`${transportProviderLabel(provider.providerId, props.transportProviders)} pairing code requested.`}
            onCancelLinking={props.onCancelLinking}
            onRefresh={props.onRefresh}
            onRequestPairingCode={props.onRequestPairingCode}
          />
        ) : null}
      </Space>
    </Card>
  );
}

function ActiveLinkingPanel(props: {
  title: string;
  provider: WhatsAppSessionProviderLinkState;
  qrCode?: WhatsAppQrCodeView | null | undefined;
  pairingCode?: WhatsAppPairingCodeView | null | undefined;
  stale?: boolean | undefined;
  canCancel: boolean;
  qrEmptyDescription: string;
  successMessage: string;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onRequestPairingCode: (phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}): ReactElement {
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Typography.Text strong>{props.title}</Typography.Text>
      <div className="provider-link-qr">
        {props.qrCode?.matrix?.length && !props.stale
          ? <QrMatrixCanvas matrix={props.qrCode.matrix} />
          : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.qrEmptyDescription} />}
      </div>
      <PairingCodeRequestForm
        id={`active:${props.provider.providerId}`}
        pairingCode={props.pairingCode}
        successMessage={props.successMessage}
        disabled={!props.provider.canRequestPairingCode}
        onRequestPairingCode={props.onRequestPairingCode}
      />
      <Space wrap>
        {props.canCancel ? (
          <Button icon={<Square size={15} />} onClick={() => void props.onCancelLinking()}>Cancel linking</Button>
        ) : null}
        <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
      </Space>
    </Space>
  );
}

function AccountRoutingPanel(props: {
  account: WhatsAppSessionGroup;
  profileTemplates: BotProfileTemplateSummary[];
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const kind = Form.useWatch('kind', form) as string | undefined;
  const accountId = props.account.whatsAppAccountId;
  const routeState = useOptionalPageData<{ routes: WhatsAppAccountRouteState[] }>(
    accountId ? `/api/v1/whatsapp-accounts/${encodeURIComponent(accountId)}/routes` : null,
    props.refreshKey,
    props.onAuthLost
  );
  const profileOptions = props.profileTemplates.map((profile) => ({
    value: profile.botProfileId,
    label: profile.botProfileDisplayName ?? profile.botProfileId
  }));
  const reload = () => routeState.reload();
  const deleteRoute = (route: WhatsAppAccountRouteState) => {
    if (!accountId) return;
    modal.confirm({
      title: 'Delete route',
      content: `Delete ${routeLabel(route)}?`,
      okText: 'Delete route',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/whatsapp-accounts/${encodeURIComponent(accountId)}/routes/${encodeURIComponent(route.id)}`, { method: 'DELETE' });
          message.success('Route deleted.');
          reload();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  if (!accountId) {
    return (
      <Alert
        type="info"
        showIcon
        message="Routes are available after this linked-device session has a WhatsApp WID."
      />
    );
  }

  return (
    <AsyncBoundary state={routeState}>
      {(data) => (
        <Space direction="vertical" size="large" className="full-width">
          <Alert
            type="info"
            showIcon
            message="Routes decide which bot preset handles account traffic seen by every linked device."
          />
          <Card title="Routes" size="small">
            <ResourceList
              rows={data.routes}
              preferredColumns={['kind', 'matchValue', 'botProfileDisplayName', 'botProfileId', 'scopeName', 'scopeId', 'priority', 'enabled']}
              hiddenColumns={['id', 'whatsAppAccountId', 'createdAt', 'updatedAt']}
              actions={(row) => (
                <Button danger size="small" icon={<Trash2 size={15} />} onClick={() => deleteRoute(row as WhatsAppAccountRouteState)}>
                  Delete
                </Button>
              )}
            />
            {!data.routes.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No routes configured" /> : null}
          </Card>
          <Card title="Add or Update Route" size="small">
            <Form
              form={form}
              layout="vertical"
              initialValues={{
                kind: 'DEFAULT',
                matchValue: '',
                botProfileId: props.profileTemplates[0]?.botProfileId,
                scopeId: '',
                enabled: true,
                priority: 100
              }}
              onFinish={async (values) => {
                try {
                  await api(`/api/v1/whatsapp-accounts/${encodeURIComponent(accountId)}/routes`, {
                    method: 'POST',
                    bodyJson: values
                  });
                  message.success('Route saved.');
                  form.setFieldsValue({ matchValue: '', scopeId: '', enabled: true, priority: 100 });
                  reload();
                } catch (error) {
                  message.error(errorMessage(error));
                }
              }}
            >
              <Form.Item name="kind" label="Route type" rules={[{ required: true }]}>
                <Select
                  options={[
                    { value: 'DEFAULT', label: 'Default' },
                    { value: 'CHAT', label: 'Chat or group' },
                    { value: 'COMMAND_PREFIX', label: 'Command prefix' }
                  ]}
                />
              </Form.Item>
              {kind && kind !== 'DEFAULT' ? (
                <Form.Item
                  name="matchValue"
                  label={kind === 'CHAT' ? 'Chat ID' : 'Command prefix'}
                  rules={[{ required: true }]}
                >
                  <Input placeholder={kind === 'CHAT' ? '120363...@g.us or 351...@c.us' : '/gallery'} />
                </Form.Item>
              ) : null}
              <Form.Item name="botProfileId" label="Bot preset" rules={[{ required: true }]}>
                <Select showSearch options={profileOptions} optionFilterProp="label" />
              </Form.Item>
              <Form.Item name="scopeId" label="Scope ID">
                <Input />
              </Form.Item>
              <Form.Item name="priority" label="Priority" rules={[{ required: true }]}>
                <InputNumber min={1} max={100000} className="full-width" />
              </Form.Item>
              <Form.Item name="enabled" label="Enabled" valuePropName="checked">
                <Switch />
              </Form.Item>
              <Button type="primary" htmlType="submit">Save route</Button>
            </Form>
          </Card>
        </Space>
      )}
    </AsyncBoundary>
  );
}

function LinkNewWhatsAppSessionDrawer(props: {
  open: boolean;
  onClose: () => void;
  onCreated: (sessionId: string) => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const displayName = Form.useWatch('displayName', form) as string | undefined;
  const canStartLinking = Boolean(displayName?.trim());

  return (
    <Drawer title="Link WhatsApp Account" open={props.open} onClose={props.onClose} width={640} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        initialValues={{
          displayName: ''
        }}
        onFinish={async (values) => {
          try {
            const linked = await api<WhatsAppSessionLinkState>('/api/v1/whatsapp-sessions/link', {
              method: 'POST',
              bodyJson: { displayName: values.displayName }
            });
            message.success('WhatsApp linking started. A stopped bot will be created after the account links.');
            props.onCreated(linked.session.whatsAppSessionId);
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="displayName" label="Bot name" rules={[{ required: true }]}><Input /></Form.Item>
        <Button type="primary" htmlType="submit" disabled={!canStartLinking}>Start linking</Button>
      </Form>
    </Drawer>
  );
}

function CreateProfileTemplateDrawer(props: {
  open: boolean;
  sessions: WhatsAppSessionSummary[];
  profiles: BotProfileState[];
  transportProviders: TransportProviderMetadata[];
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const selectedSessionIds = Form.useWatch('sessionIds', form) as string[] | undefined;
  const nextPort = nextAvailablePort(props.profiles);
  return (
    <Drawer title="Create Bot Preset" open={props.open} onClose={props.onClose} width={720} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        initialValues={{
          botProfileId: '',
          botProfileDisplayName: '',
          settings: defaultSharedSettings(),
          sessionIds: [],
          firstAppPort: nextPort
        }}
        onFinish={async (values) => {
          try {
            await api('/api/v1/profiles/templates', {
              method: 'POST',
              bodyJson: {
                botProfileId: values.botProfileId,
                botProfileDisplayName: values.botProfileDisplayName || undefined,
                settings: normalizedSharedSettings(values.settings)
              }
            });
            const sessionIds = Array.isArray(values.sessionIds) ? values.sessionIds as string[] : [];
            const ports = nextAvailablePorts(props.profiles, sessionIds.length, Number(values.firstAppPort ?? nextPort));
            await Promise.all(sessionIds.map((sessionId, index) => {
              const session = props.sessions.find((candidate) => candidate.whatsAppSessionId === sessionId);
              return api('/api/v1/profiles', {
                method: 'POST',
                bodyJson: {
                  whatsAppSessionId: sessionId,
                  botProfileId: values.botProfileId,
                  runtimeBindingDisplayName: session?.whatsAppSessionDisplayName ?? values.botProfileDisplayName ?? values.botProfileId,
                  appPort: ports[index] ?? nextPort,
                  settings: normalizedSharedSettings(values.settings)
                }
              });
            }));
            message.success('Bot preset created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="botProfileId" label="Preset ID" rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item name="botProfileDisplayName" label="Preset display name"><Input /></Form.Item>
        <SharedProfileSettingsFields transportProviders={props.transportProviders} />
        <Form.Item name="sessionIds" label="Attach existing WhatsApp accounts">
          <StringListInput
            mode="multiple"
            allowClear
            placeholder="Optionally attach accounts now"
            options={props.sessions.map((session) => ({
              value: session.whatsAppSessionId,
              label: `${session.whatsAppSessionDisplayName ?? session.whatsAppSessionId}${session.whatsAppSessionWid ? ` (${session.whatsAppSessionWid})` : ''}`
            }))}
            optionFilterProp="label"
          />
        </Form.Item>
        {selectedSessionIds?.length ? (
          <Form.Item name="firstAppPort" label="First app port" rules={[{ required: true }]}>
            <InputNumber min={1} max={65535} className="full-width" />
          </Form.Item>
        ) : null}
        <Button type="primary" htmlType="submit">Create preset</Button>
      </Form>
    </Drawer>
  );
}

function AttachSessionToProfileDrawer(props: {
  profile: BotProfileDetail | null;
  account: WhatsAppSessionSummary | null;
  profiles: BotProfileState[];
  transportProviders: TransportProviderMetadata[];
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const nextPort = nextAvailablePort(props.profiles);
  const profile = props.profile;
  const account = props.account;
  return (
    <Drawer
      title="Attach Bot"
      open={props.open}
      onClose={props.onClose}
      width={640}
      destroyOnClose
    >
      {profile && account ? (
        <Form
          layout="vertical"
          initialValues={{
            runtimeBindingDisplayName: account.whatsAppSessionDisplayName ?? profile.profile.botProfileDisplayName ?? profile.profile.botProfileId,
            appPort: nextPort,
            settings: profile.config.settings
          }}
          onFinish={async (values) => {
            try {
              await api('/api/v1/profiles', {
                method: 'POST',
                bodyJson: {
                  whatsAppSessionId: account.whatsAppSessionId,
                  botProfileId: profile.profile.botProfileId,
                  runtimeBindingId: values.runtimeBindingId || undefined,
                  runtimeBindingDisplayName: values.runtimeBindingDisplayName || undefined,
                  appPort: values.appPort,
                  settings: normalizedSharedSettings(values.settings)
                }
              });
              message.success('Bot attached to preset.');
              props.onCreated();
            } catch (error) {
              message.error(errorMessage(error));
            }
          }}
        >
          <Descriptions bordered size="small" column={1}>
            <Descriptions.Item label="Preset">{profile.profile.botProfileDisplayName ?? profile.profile.botProfileId}</Descriptions.Item>
            <Descriptions.Item label="Account">{account.whatsAppSessionDisplayName ?? account.whatsAppSessionId}</Descriptions.Item>
            <Descriptions.Item label="WhatsApp WID">{account.whatsAppSessionWid ?? 'Unlinked'}</Descriptions.Item>
          </Descriptions>
          <Form.Item name="runtimeBindingId" label="Bot ID"><Input /></Form.Item>
          <Form.Item name="runtimeBindingDisplayName" label="Bot display name"><Input /></Form.Item>
          <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
          <SharedProfileSettingsFields transportProviders={props.transportProviders} />
          <Button type="primary" htmlType="submit">Attach bot</Button>
        </Form>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No account selected" />}
    </Drawer>
  );
}

function AttachProfileDrawer(props: {
  account: WhatsAppSessionGroup;
  profiles: BotProfileState[];
  profileTemplates: BotProfileTemplateSummary[];
  transportProviders: TransportProviderMetadata[];
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const hasProfiles = props.profileTemplates.length > 0;
  return (
    <Drawer title="Attach Preset" open={props.open} onClose={props.onClose} width={640} destroyOnClose>
      <Form
        layout="vertical"
        initialValues={{
          whatsAppSessionId: props.account.whatsAppSessionId,
          botProfileId: props.profileTemplates[0]?.botProfileId,
          appPort: nextAvailablePort(props.profiles),
          settings: defaultSharedSettings()
        }}
        onFinish={async (values) => {
          try {
            await api('/api/v1/profiles', {
              method: 'POST',
              bodyJson: {
                ...values,
                whatsAppSessionId: props.account.whatsAppSessionId,
                settings: {
                  ...values.settings,
                  waLinkMethod: 'qr'
                }
              }
            });
            message.success('Preset attached.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="WhatsApp account">{props.account.whatsAppSessionDisplayName ?? props.account.whatsAppSessionId}</Descriptions.Item>
        </Descriptions>
        {!hasProfiles ? (
          <Alert
            type="info"
            showIcon
            message="Create a bot preset before attaching one to this account."
          />
        ) : null}
        <Form.Item name="botProfileId" label="Bot preset" rules={[{ required: true }]}>
          <Select
            showSearch
            disabled={!hasProfiles}
            placeholder="Select a bot preset"
            options={props.profileTemplates.map((profile) => ({
              value: profile.botProfileId,
              label: `${profile.botProfileDisplayName ?? profile.botProfileId} (${profile.bindingCount} bot${profile.bindingCount === 1 ? '' : 's'})`
            }))}
            optionFilterProp="label"
          />
        </Form.Item>
        <Form.Item name="runtimeBindingId" label="Bot ID"><Input /></Form.Item>
        <Form.Item name="runtimeBindingDisplayName" label="Bot display name"><Input /></Form.Item>
        <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
        <Form.Item name={['settings', 'enableWhatsappRuntime']} label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name={['settings', 'startOnOperatorConsoleBoot']} label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
        <Button type="primary" htmlType="submit" disabled={!hasProfiles}>Attach preset</Button>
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
        whatsAppSessionDisplayName: props.profile.whatsAppSessionDisplayName ?? '',
        runtimeBindingDisplayName: props.profile.runtimeBindingDisplayName ?? '',
        botProfileDisplayName: props.profile.botProfileDisplayName ?? ''
      }}
      onFinish={async (values) => {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/names`, {
            method: 'PATCH',
            bodyJson: {
              whatsAppSessionDisplayName: values.whatsAppSessionDisplayName || null,
              runtimeBindingDisplayName: values.runtimeBindingDisplayName || null,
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
      <Form.Item name="whatsAppSessionDisplayName" label="Account display name"><Input /></Form.Item>
      <Form.Item name="runtimeBindingDisplayName" label="Bot display name"><Input /></Form.Item>
      <Form.Item name="botProfileDisplayName" label="Preset display name"><Input /></Form.Item>
      <Button type="primary" htmlType="submit">Save names</Button>
    </Form>
  );
}

function ProfileSettingsForm(props: { profile: BotProfileState; transportProviders: TransportProviderMetadata[]; onChanged: () => void }): ReactElement {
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
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Form.Item name="enableWhatsappRuntime" label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="startOnOperatorConsoleBoot" label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="waPrimaryTransportProvider" label="Primary socket provider">
        <Select showSearch optionFilterProp="label" options={primaryProviderOptions(props.transportProviders, props.profile.settings.waPrimaryTransportProvider)} />
      </Form.Item>
    </Form>
  );
}

function SelectedProfileLinkPanel(props: {
  profile: BotProfileState | null;
  connectionState: AsyncState<WhatsappConnectionState>;
  transportProviders: TransportProviderMetadata[];
  linkProviders: WhatsAppSessionProviderLinkState[];
  onRuntimeAction: () => void;
  onChanged: () => void;
}): ReactElement {
  if (!props.profile) {
    return (
      <Alert
        type="info"
        showIcon
        message="Attach a bot preset to manage runtime linking for this WhatsApp account."
      />
    );
  }
  return (
    <Space direction="vertical" size="large" className="full-width">
      <SessionRuntimeControls
        profile={props.profile}
        connectionState={props.connectionState}
        transportProviders={props.transportProviders}
        linkProviders={props.linkProviders}
        onRuntimeAction={props.onRuntimeAction}
        onChanged={props.onChanged}
      />
      <Card title="Bot Settings" size="small">
        <ProfileSettingsForm profile={props.profile} transportProviders={props.transportProviders} onChanged={props.onChanged} />
      </Card>
    </Space>
  );
}

function SessionRuntimeControls(props: {
  profile: BotProfileState;
  connectionState: AsyncState<WhatsappConnectionState>;
  transportProviders: TransportProviderMetadata[];
  linkProviders: WhatsAppSessionProviderLinkState[];
  onRuntimeAction: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const requestRuntimeAction = async (action: 'start' | 'stop' | 'restart') => {
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/${action}`, { method: 'POST' });
      message.success(action === 'start' ? 'Bot start requested.' : action === 'stop' ? 'Bot stop requested.' : 'Bot restart requested.');
      props.connectionState.reload();
      props.onRuntimeAction();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Card title="Bot Container" size="small">
      <Space direction="vertical" size="middle" className="full-width">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Bot">{props.profile.runtimeBindingDisplayName ?? props.profile.runtimeBindingId}</Descriptions.Item>
          <Descriptions.Item label="Preset">{props.profile.botProfileDisplayName ?? props.profile.botProfileId}</Descriptions.Item>
          <Descriptions.Item label="Env file">{props.profile.envFile}</Descriptions.Item>
          <Descriptions.Item label="Status"><StatusTag value={props.profile.bot.running ? 'running' : 'stopped'} /></Descriptions.Item>
        </Descriptions>
        <Space wrap>
          <Button type="primary" icon={<Play size={15} />} disabled={props.profile.bot.running} onClick={() => void requestRuntimeAction('start')}>
            Start bot
          </Button>
          <Button icon={<Square size={15} />} disabled={!props.profile.bot.running} onClick={() => void requestRuntimeAction('stop')}>
            Stop
          </Button>
          <Button icon={<RotateCw size={15} />} disabled={!props.profile.bot.running} onClick={() => void requestRuntimeAction('restart')}>
            Restart
          </Button>
        </Space>
        <AsyncBoundary state={props.connectionState}>
          {(connection) => (
            <RuntimeTransportStatus
              connection={connection}
              transportProviders={props.transportProviders}
              linkProviders={props.linkProviders}
            />
          )}
        </AsyncBoundary>
      </Space>
    </Card>
  );
}

function RuntimeTransportStatus(props: {
  connection: WhatsappConnectionState;
  transportProviders: TransportProviderMetadata[];
  linkProviders: WhatsAppSessionProviderLinkState[];
}): ReactElement {
  const status = props.connection.runtimeStatus;
  if (!status) {
    return (
      <Alert
        type="info"
        showIcon
        message="Runtime status unavailable"
        description={props.connection.runtimeStatusError?.message ?? 'The bot runtime is not reachable from the operator console.'}
      />
    );
  }
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <TransportStatusSnapshotView
        status={status.transport}
        whatsappReady={status.whatsappReady}
        runtime={status.runtime}
        transportProviders={props.transportProviders}
        linkProviders={props.linkProviders}
      />
    </Space>
  );
}

function TransportStatusSnapshotView(props: {
  status: TransportStatusSnapshot;
  whatsappReady: boolean;
  runtime: string;
  transportProviders: TransportProviderMetadata[];
  linkProviders: WhatsAppSessionProviderLinkState[];
}): ReactElement {
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {props.status.fallbackActive ? (
        <Alert
          type="warning"
          showIcon
          message="Primary transport degraded"
          description={props.status.fallbackReason ?? 'The primary transport provider reported degraded status.'}
        />
      ) : null}
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Runtime">{props.runtime}</Descriptions.Item>
        <Descriptions.Item label="Transport mode"><StatusTag value={props.status.mode} positive={['mock', 'web', 'baileys', 'whatsmeow', 'hybrid']} /></Descriptions.Item>
        <Descriptions.Item label="Active provider">{props.status.activeProviderId ?? 'none'}</Descriptions.Item>
        <Descriptions.Item label="WhatsApp ready"><StatusTag value={props.whatsappReady ? 'ready' : 'not ready'} positive={['ready']} negative={['not ready']} /></Descriptions.Item>
      </Descriptions>
      <Space direction="vertical" size={8} className="full-width transport-provider-list">
        {props.status.components.map((component) => (
          <TransportProviderStatusRow
            key={`${component.providerId}-${component.role}`}
            component={component}
            transportProviders={props.transportProviders}
            linkProvider={props.linkProviders.find((provider) => provider.providerId === component.providerId)}
          />
        ))}
      </Space>
    </Space>
  );
}

function TransportProviderStatusRow(props: {
  component: TransportProviderStatus;
  transportProviders: TransportProviderMetadata[];
  linkProvider?: WhatsAppSessionProviderLinkState | undefined;
}): ReactElement {
  const component = props.component;
  const provider = providerMetadataOrDefault(component.providerId, props.transportProviders);
  const linkedOnDemand = component.state === 'idle' && Boolean(props.linkProvider?.linked);
  const roleLabel = component.role === 'primary'
    ? 'primary'
    : component.role === 'mock'
      ? 'mock'
      : `secondary (${provider.kind})`;
  const readinessLabel = component.ready
    ? 'ready'
    : linkedOnDemand ? 'ready (on demand)' : 'not ready';
  const linkLabel = component.connected ? 'connected' : linkedOnDemand ? 'linked' : 'not linked';
  const renderedFeatures = component.role === 'feature' || component.role === 'fallback'
    ? component.effectiveFeatures ?? []
    : [];
  return (
    <div className="transport-provider-row">
      <Space direction="vertical" size={2} className="full-width">
        <Space size={6} wrap>
          <Typography.Text strong>{transportProviderLabel(component.providerId, props.transportProviders)}</Typography.Text>
          <StatusTag value={roleLabel} positive={['primary', 'secondary (socket)', 'secondary (web)', 'mock']} />
          <StatusTag value={linkLabel} positive={['connected', 'linked']} negative={['not linked']} />
          <StatusTag value={readinessLabel} positive={['ready', 'ready (on demand)']} negative={['not ready']} />
        </Space>
        {renderedFeatures.length ? (
          <Typography.Text type="secondary">
            Routing features: {featureListLabel(renderedFeatures)}
          </Typography.Text>
        ) : null}
        {component.userWid ? <Typography.Text type="secondary" copyable>{component.userWid}</Typography.Text> : null}
        {component.message ? <Typography.Text type="secondary">{component.message}</Typography.Text> : null}
      </Space>
    </div>
  );
}

function defaultTransportProviders(): TransportProviderMetadata[] {
  return [
    {
      id: 'whatsmeow',
      label: 'whatsmeow',
      kind: 'socket',
      primaryEligible: true,
      linkable: true,
      defaultOrder: 10
    },
    {
      id: 'baileys',
      label: 'Baileys',
      kind: 'socket',
      primaryEligible: true,
      linkable: true,
      defaultOrder: 20
    },
    {
      id: 'web',
      label: 'WhatsApp Web',
      kind: 'web',
      primaryEligible: false,
      linkable: true,
      defaultOrder: 100
    },
    {
      id: 'mock',
      label: 'Mock',
      kind: 'mock',
      primaryEligible: false,
      linkable: false,
      defaultOrder: 1000
    }
  ];
}

function transportProviderLabel(providerId: string, providers: TransportProviderMetadata[] = defaultTransportProviders()): string {
  return providers.find((provider) => provider.id === providerId)?.label ?? providerId;
}

function normalizeProviderId(value: unknown, fallback = DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID): string {
  const providerId = String(value ?? '').trim();
  return providerId || fallback;
}

function primaryProviderOptions(providers: TransportProviderMetadata[], current?: string | undefined): Array<{ value: string; label: string }> {
  const currentProviderId = current ? normalizeProviderId(current, '') : '';
  const options = providers
    .filter((provider) => provider.primaryEligible)
    .sort((left, right) => (left.id === currentProviderId ? 0 : 1) - (right.id === currentProviderId ? 0 : 1) ||
      left.defaultOrder - right.defaultOrder ||
      left.label.localeCompare(right.label))
    .map((provider) => ({ value: provider.id, label: provider.label }));
  if (currentProviderId && !options.some((option) => option.value === currentProviderId)) {
    options.unshift({ value: currentProviderId, label: currentProviderId });
  }
  return options;
}

function primarySocketProviderId(profile: BotProfileState | null): SocketTransportProviderId {
  return normalizeProviderId(profile?.settings.waPrimaryTransportProvider);
}

function pairingCodeForProvider(
  pairingCode: WhatsAppPairingCodeView | null | undefined,
  providerId: string
): WhatsAppPairingCodeView | null | undefined {
  if (!pairingCode) {
    return pairingCode;
  }
  return (pairingCode.providerId ?? 'whatsmeow') === providerId ? pairingCode : null;
}

function qrCodeForProvider(
  qrCode: WhatsAppQrCodeView | null | undefined,
  providerId: string
): WhatsAppQrCodeView | null | undefined {
  if (!qrCode) {
    return qrCode;
  }
  return (qrCode.providerId ?? 'whatsmeow') === providerId ? qrCode : null;
}

function providerLinkRows(
  session: WhatsAppSessionLinkState['session'],
  primaryProviderId: SocketTransportProviderId,
  transportProviders: TransportProviderMetadata[],
  runtimeTransportStatus?: TransportStatusSnapshot | null | undefined
): WhatsAppSessionProviderLinkState[] {
  const sourceRows = session.providers?.length
    ? session.providers
    : linkableProviderIds(primaryProviderId, transportProviders).map((providerId) => providerFallback(session, providerId, primaryProviderId, transportProviders));
  const sourceByProvider = new Map(sourceRows.map((provider) => [provider.providerId, provider]));
  const providerOrder = linkableProviderIds(primaryProviderId, transportProviders, sourceRows.map((provider) => provider.providerId));
  return providerOrder.map((providerId) => mergeLiveProviderStatus(
    decorateProviderRole(
      sourceByProvider.get(providerId) ?? providerFallback(session, providerId, primaryProviderId, transportProviders),
      primaryProviderId,
      transportProviders
    ),
    runtimeTransportStatus,
    transportProviders
  ));
}

function mergeLiveProviderStatus(
  provider: WhatsAppSessionProviderLinkState,
  runtimeTransportStatus: TransportStatusSnapshot | null | undefined,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  const runtimeProvider = runtimeTransportStatus?.components.find((component) => component.providerId === provider.providerId);
  if (!runtimeProvider) {
    return provider;
  }
  const providerLabel = transportProviderLabel(provider.providerId, transportProviders);
  if (!runtimeProvider.ready) {
    const hasSavedAuth = provider.status === 'linked' || provider.status === 'saved_credentials' || provider.linked || Boolean(provider.userWid);
    const savedAuthIdle = provider.role === 'feature' && runtimeProvider.state === 'idle' && hasSavedAuth;
    return {
      ...provider,
      status: savedAuthIdle ? 'on_demand' : hasSavedAuth ? 'saved_credentials' : 'unlinked',
      linked: savedAuthIdle,
      active: false,
      canLink: !savedAuthIdle,
      canUnlink: provider.canUnlink || hasSavedAuth,
      ...(runtimeProvider.capabilities ? { capabilities: runtimeProvider.capabilities } : {}),
      ...(runtimeProvider.features ? { features: runtimeProvider.features } : {}),
      ...(runtimeProvider.effectiveFeatures ? { effectiveFeatures: runtimeProvider.effectiveFeatures } : {}),
      ...(runtimeProvider.coveredByHigherPriorityFeatures ? { coveredByHigherPriorityFeatures: runtimeProvider.coveredByHigherPriorityFeatures } : {}),
      message: savedAuthIdle
        ? `${providerLabel} feature provider is linked and idle; it starts on demand for routed features.`
        : runtimeProvider.message
        ? `${providerLabel} live runtime provider is not ready: ${runtimeProvider.message}`
        : `${providerLabel} live runtime provider is ${runtimeProvider.state}.`
    };
  }
  return {
    ...provider,
    status: 'linked',
    linked: true,
    // A ready runtime component is the live provider state; do not keep showing setup/linking controls from persisted linker rows.
    active: false,
    canLink: false,
    canUnlink: true,
    ...(runtimeProvider.userWid ? { userWid: runtimeProvider.userWid } : {}),
    ...(runtimeProvider.capabilities ? { capabilities: runtimeProvider.capabilities } : {}),
    ...(runtimeProvider.features ? { features: runtimeProvider.features } : {}),
    ...(runtimeProvider.effectiveFeatures ? { effectiveFeatures: runtimeProvider.effectiveFeatures } : {}),
    ...(runtimeProvider.coveredByHigherPriorityFeatures ? { coveredByHigherPriorityFeatures: runtimeProvider.coveredByHigherPriorityFeatures } : {}),
    message: runtimeProvider.userWid
      ? `${providerLabel} live runtime provider is connected as ${runtimeProvider.userWid}.`
      : `${providerLabel} live runtime provider is connected.`
  };
}

function providerIsConfirmedLinked(provider: WhatsAppSessionProviderLinkState): boolean {
  return provider.status === 'linked' && (provider.linked || Boolean(provider.userWid));
}

function linkableProviderIds(
  primaryProviderId: string,
  transportProviders: TransportProviderMetadata[],
  extraProviderIds: readonly string[] = []
): string[] {
  const extraProviderSet = new Set(extraProviderIds);
  const providers = orderedLinkableProviderMetadata(primaryProviderId, transportProviders, extraProviderIds);
  const catalogs = providerCapabilityViews(primaryProviderId, providers);
  return providers
    .filter((provider) => provider.id === primaryProviderId ||
      extraProviderSet.has(provider.id) ||
      (catalogs.get(provider.id)?.effectiveFeatures?.length ?? 0) > 0)
    .map((provider) => provider.id);
}

function orderedLinkableProviderMetadata(
  primaryProviderId: string,
  transportProviders: TransportProviderMetadata[],
  extraProviderIds: readonly string[] = []
): TransportProviderMetadata[] {
  const providerMap = new Map<string, TransportProviderMetadata>();
  for (const provider of [
    providerMetadataOrDefault(primaryProviderId, transportProviders),
    ...transportProviders,
    ...extraProviderIds.map((providerId) => providerMetadataOrDefault(providerId, transportProviders))
  ]) {
    if (provider.linkable && !providerMap.has(provider.id)) {
      providerMap.set(provider.id, provider);
    }
  }
  return [...providerMap.values()]
    .sort((left, right) => compareProviderMetadataForRuntimeOrder(primaryProviderId, left, right));
}

function providerMetadataOrDefault(providerId: string, providers: TransportProviderMetadata[]): TransportProviderMetadata {
  return providers.find((provider) => provider.id === providerId) ?? {
    id: providerId,
    label: providerId,
    kind: providerId === 'web' ? 'web' : 'socket',
    primaryEligible: providerId !== 'mock' && providerId !== 'web',
    linkable: providerId !== 'mock',
    defaultOrder: 500
  };
}

function providerCapabilityView(
  providerId: string,
  primaryProviderId: string,
  role: WhatsAppSessionProviderLinkState['role'],
  transportProviders: TransportProviderMetadata[]
): Pick<WhatsAppSessionProviderLinkState, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'> {
  const providers = orderedLinkableProviderMetadata(primaryProviderId, transportProviders, [providerId]);
  const catalog = providerCapabilityViews(primaryProviderId, providers).get(providerId);
  if (catalog) {
    return catalog;
  }
  const metadata = providerMetadataOrDefault(providerId, transportProviders);
  const capabilities = uniqueStrings(metadata.capabilities ?? []);
  const features = uniqueTransportFeatures(metadata.capabilities ?? []);
  return {
    capabilities,
    features,
    effectiveFeatures: role === 'primary' ? features : []
  };
}

function providerCapabilityViews(
  primaryProviderId: string,
  providers: readonly TransportProviderMetadata[]
): Map<string, Pick<WhatsAppSessionProviderLinkState, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'>> {
  const catalogs = new Map<string, Pick<WhatsAppSessionProviderLinkState, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'>>();
  const coveredFeatures = new Set<string>();
  for (const provider of providers) {
    const capabilities = uniqueStrings(provider.capabilities ?? []);
    const features = uniqueTransportFeatures(provider.capabilities ?? []);
    if (provider.id === primaryProviderId || provider.kind === 'mock') {
      catalogs.set(provider.id, {
        capabilities,
        features,
        effectiveFeatures: features
      });
    } else {
      const effectiveFeatures = features.filter((feature) => !coveredFeatures.has(feature));
      const effectiveSet = new Set(effectiveFeatures);
      const coveredByHigherPriorityFeatures = features.filter((feature) => !effectiveSet.has(feature));
      catalogs.set(provider.id, {
        capabilities,
        features,
        effectiveFeatures,
        coveredByHigherPriorityFeatures
      });
    }
    for (const feature of features) {
      coveredFeatures.add(feature);
    }
  }
  return catalogs;
}

function providerShouldRenderAsFeature(provider: WhatsAppSessionProviderLinkState): boolean {
  return provider.active || Boolean(provider.effectiveFeatures?.length);
}

function uniqueTransportFeatures(capabilities: readonly string[]): string[] {
  return uniqueStrings(capabilities).filter((methodName) => !TRANSPORT_LIFECYCLE_METHOD_NAMES.has(methodName));
}

function uniqueStrings(values: readonly string[]): string[] {
  return values.filter((value, index, all) => value && all.indexOf(value) === index);
}

function featureListLabel(features: readonly string[]): string {
  return features.length ? features.map(featureLabel).join(', ') : 'None';
}

function featureLabel(methodName: string): string {
  return methodName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/^./, (letter) => letter.toUpperCase());
}

function compareProviderMetadataForRuntimeOrder(
  primaryProviderId: string,
  left: TransportProviderMetadata,
  right: TransportProviderMetadata
): number {
  return providerRuntimeTier(primaryProviderId, left) - providerRuntimeTier(primaryProviderId, right) ||
    left.defaultOrder - right.defaultOrder ||
    left.label.localeCompare(right.label) ||
    left.id.localeCompare(right.id);
}

function providerRuntimeTier(primaryProviderId: string, provider: TransportProviderMetadata): number {
  if (provider.id === primaryProviderId) return 0;
  if (provider.kind === 'socket' || provider.primaryEligible) return 1;
  if (provider.kind === 'web') return 2;
  if (provider.kind === 'feature') return 3;
  return 4;
}

function providerFallback(
  session: WhatsAppSessionLinkState['session'],
  providerId: LinkableTransportProviderId,
  primaryProviderId: SocketTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  if (providerId === primaryProviderId) {
    return primaryProviderFallback(session, primaryProviderId, transportProviders);
  }
  return featureProviderFallback(session, providerId, transportProviders);
}

function primaryProviderFallback(
  session: WhatsAppSessionLinkState['session'],
  providerId: SocketTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  const linked = Boolean(session.wid);
  const providerLabel = transportProviderLabel(providerId, transportProviders);
  return {
    providerId,
    role: 'primary',
    status: linked ? 'linked' : 'unlinked',
    linked,
    active: session.active,
    canLink: !linked,
    canRequestPairingCode: true,
    canUnlink: linked,
    ...(session.wid ? { userWid: session.wid } : {}),
    message: linked ? `Primary ${providerLabel} transport is linked.` : `No primary ${providerLabel} transport is linked.`
  };
}

function featureProviderFallback(
  session: WhatsAppSessionLinkState['session'],
  providerId: LinkableTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  const linked = providerId === 'whatsmeow' ? Boolean(session.wid) : false;
  return {
    providerId,
    role: 'feature',
    status: linked ? 'saved_credentials' : 'unlinked',
    linked,
    active: false,
    canLink: !linked,
    canRequestPairingCode: true,
    canUnlink: linked,
    ...(linked && session.wid ? { userWid: session.wid } : {}),
    message: providerCredentialsMessage(providerId, linked, 'feature', transportProviders)
  };
}

function decorateProviderRole(
  provider: WhatsAppSessionProviderLinkState,
  primaryProviderId: SocketTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  const role = provider.providerId === primaryProviderId ? 'primary' : 'feature';
  const catalog = providerCapabilityView(provider.providerId, primaryProviderId, role, transportProviders);
  return {
    ...provider,
    role,
    ...catalog,
    message: provider.message ?? providerCredentialsMessage(provider.providerId, provider.linked, role, transportProviders)
  };
}

function providerCredentialsMessage(
  providerId: LinkableTransportProviderId,
  linked: boolean,
  role: WhatsAppSessionProviderLinkState['role'],
  transportProviders: TransportProviderMetadata[] = defaultTransportProviders()
): string {
  const providerLabel = transportProviderLabel(providerId, transportProviders);
  if (role === 'primary') {
    return linked
      ? `Primary ${providerLabel} transport is linked.`
      : `No primary ${providerLabel} transport is linked.`;
  }
  return linked
    ? `Saved ${providerLabel} feature-provider credentials are present.`
    : `No saved ${providerLabel} feature-provider credentials were found.`;
}

interface WhatsAppQrCodeView {
  value?: string | undefined;
  providerId?: string | undefined;
  receivedAt?: string | undefined;
  matrix?: string[] | undefined;
}

interface WhatsAppPairingCodeView {
  code?: string | undefined;
  providerId?: string | undefined;
  receivedAt?: string | undefined;
  expiresAt?: string | undefined;
}

function PairingCodeRequestForm(props: {
  id: string;
  disabled?: boolean | undefined;
  pairingCode?: WhatsAppPairingCodeView | null | undefined;
  successMessage: string;
  onRequestPairingCode: (phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}): ReactElement {
  const { message } = App.useApp();
  const [phoneNumber, setPhoneNumber] = useState('');
  const [requestedCode, setRequestedCode] = useState('');
  useEffect(() => {
    setRequestedCode('');
  }, [props.id]);
  const requestPairingCode = async () => {
    try {
      const result = await props.onRequestPairingCode(phoneNumber);
      if (result?.canceled) {
        return;
      }
      setRequestedCode(result?.code ?? '');
      message.success(props.successMessage);
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const visibleCode = requestedCode || props.pairingCode?.code || 'Unset';
  return (
    <Space direction="vertical" className="full-width">
      <div className="pairing-code-request-row">
        <Input
          value={phoneNumber}
          onChange={(event) => setPhoneNumber(event.target.value)}
          placeholder="Phone number with country code"
          disabled={Boolean(props.disabled)}
        />
        <Button
          icon={<RefreshCw size={15} />}
          onClick={() => void requestPairingCode()}
          disabled={props.disabled || !phoneNumber.trim()}
        >
          Request code
        </Button>
      </div>
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Pairing code">{visibleCode}</Descriptions.Item>
        {props.pairingCode?.receivedAt ? <Descriptions.Item label="Received">{props.pairingCode.receivedAt}</Descriptions.Item> : null}
        {props.pairingCode?.expiresAt ? <Descriptions.Item label="Expires">{props.pairingCode.expiresAt}</Descriptions.Item> : null}
      </Descriptions>
    </Space>
  );
}

function providerStatusLabel(status: WhatsAppSessionProviderLinkState['status']): string {
  if (status === 'saved_credentials') {
    return 'saved auth';
  }
  if (status === 'on_demand') {
    return 'on demand';
  }
  return status;
}

function SharedProfileSettingsFields(props: { transportProviders: TransportProviderMetadata[] }): ReactElement {
  return (
    <>
      <Form.Item name={['settings', 'enableWhatsappRuntime']} label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name={['settings', 'startOnOperatorConsoleBoot']} label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name={['settings', 'waPrimaryTransportProvider']} label="Primary socket provider">
        <Select
          showSearch
          optionFilterProp="label"
          options={primaryProviderOptions(props.transportProviders)}
        />
      </Form.Item>
      <Form.Item name={['settings', 'waPairingCodeShowNotification']} label="Show pairing-code notification" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name={['settings', 'waPairingCodeIntervalMs']} label="Pairing-code interval ms">
        <InputNumber min={30000} max={600000} step={30000} className="full-width" />
      </Form.Item>
    </>
  );
}

function defaultSharedSettings(): Omit<BotProfileState['settings'], 'envExists'> {
  return {
    enableWhatsappRuntime: true,
    startOnOperatorConsoleBoot: false,
    waPrimaryTransportProvider: DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID,
    waLinkMethod: 'qr',
    waPairingPhoneNumber: '',
    waPairingCodeShowNotification: true,
    waPairingCodeIntervalMs: 180000
  };
}

function normalizedSharedSettings(settings: Partial<BotProfileState['settings']> | undefined): Omit<BotProfileState['settings'], 'envExists'> {
  const fallback = defaultSharedSettings();
  return {
    enableWhatsappRuntime: settings?.enableWhatsappRuntime === true,
    startOnOperatorConsoleBoot: settings?.startOnOperatorConsoleBoot === true,
    waPrimaryTransportProvider: normalizeProviderId(settings?.waPrimaryTransportProvider),
    waLinkMethod: 'qr',
    waPairingPhoneNumber: '',
    waPairingCodeShowNotification: settings?.waPairingCodeShowNotification !== false,
    waPairingCodeIntervalMs: Number(settings?.waPairingCodeIntervalMs) > 0
      ? Number(settings?.waPairingCodeIntervalMs)
      : fallback.waPairingCodeIntervalMs
  };
}

function DangerZone(props: {
  account: WhatsAppSessionGroup;
  profile: BotProfileState | null;
  linkState?: WhatsAppSessionLinkState | null;
  onChanged: () => void;
  onClose: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const linked = Boolean(props.account.wid);
  const activeLinking = Boolean(props.linkState?.session?.active && props.linkState.session.state !== 'UNLINKING');
  const runtimeRunning = props.account.runningProfiles > 0;
  const selectedProfile = props.profile;
  const forgetSession = () => {
    const sessionName = props.account.whatsAppSessionDisplayName ?? props.account.whatsAppSessionId;
    const bindingText = `${props.account.profileCount} bot${props.account.profileCount === 1 ? '' : 's'}`;
    const linkEffect = linked
      ? 'WhatsApp will be unlinked before the account is deleted.'
      : activeLinking
        ? 'The active account linker will be stopped first; because no WhatsApp WID is bound, deletion then happens immediately.'
        : 'No WhatsApp WID is bound, so deletion happens immediately.';
    modal.confirm({
      title: 'Forget WhatsApp account',
      content: runtimeRunning
        ? `Forget ${sessionName}? This deletes the WhatsApp account and ${bindingText}. It has ${props.account.runningProfiles} running bot${props.account.runningProfiles === 1 ? '' : 's'}; the console will stop them first. ${linkEffect}`
        : `Forget ${sessionName}? This deletes the WhatsApp account and ${bindingText}. ${linkEffect}`,
      okText: 'Forget account',
      okType: 'danger',
      async onOk() {
        try {
          const result = await api<{ deleted?: boolean; deletePending?: boolean }>(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}`, {
            method: 'DELETE',
            bodyJson: { confirm: true, stopRunningRuntime: runtimeRunning }
          });
          message.success(linked ? 'Account unlink and forget requested.' : 'Account forgotten.');
          props.onChanged();
          if (result.deleted || !linked) {
            props.onClose();
            return;
          }
          if (result.deletePending) {
            window.setTimeout(props.onChanged, 1500);
            window.setTimeout(props.onChanged, 5000);
          }
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert type="warning" showIcon message="Dangerous account and bot operations" />
      {linked ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this account will unlink WhatsApp first, then delete the WhatsApp account and its bots."
        />
      ) : null}
      {!linked && activeLinking ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this account will stop the active linker, then delete the account because no WhatsApp WID is bound."
        />
      ) : null}
      {runtimeRunning ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this account will stop running bots first."
        />
      ) : null}
      <Space wrap>
        <Button danger icon={<Trash2 size={15} />} onClick={forgetSession}>
          {runtimeRunning ? 'Stop bots and forget account' : 'Forget account'}
        </Button>
        {selectedProfile ? (
          <Button danger icon={<Trash2 size={15} />} onClick={async () => {
          try {
            await api(`/api/v1/profiles/${encodeURIComponent(selectedProfile.envFile)}`, { method: 'DELETE' });
            message.success('Bot deleted.');
            props.onChanged();
            props.onClose();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}>Delete selected bot</Button>
        ) : null}
      </Space>
    </Space>
  );
}

function SessionStatusPanel(props: { session: WhatsappSessionState | undefined }): ReactElement | null {
  const session = props.session;
  if (!session) return null;
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Web auth strategy">{session.authStrategy}</Descriptions.Item>
        <Descriptions.Item label="Web auth client ID">{session.clientId}</Descriptions.Item>
        <Descriptions.Item label="Storage scope"><StatusTag value={session.storageScope} /></Descriptions.Item>
        <Descriptions.Item label="Web LocalAuth path">{session.localAuthPath ?? 'Web RemoteAuth'}</Descriptions.Item>
        <Descriptions.Item label="Recommended Web path">{session.recommendedLocalAuthPath ?? 'Web RemoteAuth'}</Descriptions.Item>
      </Descriptions>
      {session.message ? <Typography.Text type="secondary">{session.message}</Typography.Text> : null}
    </Space>
  );
}

const QR_QUIET_ZONE_MODULES = 4;
const QR_TARGET_SIZE_PX = 360;

function QrMatrixCanvas(props: { matrix: string[] }): ReactElement | null {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !props.matrix.length) return;
    const moduleCount = props.matrix.length;
    const totalModules = moduleCount + (QR_QUIET_ZONE_MODULES * 2);
    const cellSize = Math.max(5, Math.floor(QR_TARGET_SIZE_PX / totalModules));
    const canvasSize = totalModules * cellSize;
    canvas.width = canvasSize;
    canvas.height = canvasSize;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000000';
    props.matrix.forEach((row, y) => {
      [...row].forEach((cell, x) => {
        if (cell !== ' ' && cell !== '0') {
          context.fillRect(
            (x + QR_QUIET_ZONE_MODULES) * cellSize,
            (y + QR_QUIET_ZONE_MODULES) * cellSize,
            cellSize,
            cellSize
          );
        }
      });
    });
  }, [props.matrix]);
  if (!props.matrix.length) return null;
  return <canvas ref={canvasRef} className="qr-canvas" aria-label="WhatsApp QR code" />;
}

function whatsAppSessionGroups(profiles: BotProfileState[], sessions: WhatsAppSessionSummary[]): WhatsAppSessionGroup[] {
  const groups = new Map<string, WhatsAppSessionGroup>();
  for (const session of sessions) {
    const groupId = session.whatsAppAccountId ?? session.whatsAppSessionId;
    const existing = groups.get(groupId);
    if (existing) {
      existing.sessions.push(session);
      existing.sessionCount += 1;
      existing.lastReadyAt = latestTimestamp(existing.lastReadyAt, session.whatsAppSessionLastReadyAt);
      existing.wid = existing.wid ?? session.whatsAppSessionWid;
      existing.state = existing.state ?? session.whatsAppSessionState;
      continue;
    }
    groups.set(groupId, {
      id: groupId,
      whatsAppAccountId: session.whatsAppAccountId,
      whatsAppAccountDisplayName: session.whatsAppAccountDisplayName,
      whatsAppAccountWid: session.whatsAppAccountWid,
      whatsAppSessionId: session.whatsAppSessionId,
      whatsAppSessionDisplayName: session.whatsAppSessionDisplayName,
      wid: session.whatsAppSessionWid,
      state: session.whatsAppSessionState,
      lastReadyAt: session.whatsAppSessionLastReadyAt,
      sessionCount: 1,
      profileCount: 0,
      runningProfiles: 0,
      enabledProfiles: 0,
      sessions: [session],
      profiles: []
    });
  }
  for (const profile of profiles) {
    const groupId = profile.whatsAppAccountId ?? profile.whatsAppSessionId;
    const group = groups.get(groupId);
    if (!group) {
      continue;
    }
    group.whatsAppAccountId = group.whatsAppAccountId ?? profile.whatsAppAccountId;
    group.whatsAppAccountDisplayName = group.whatsAppAccountDisplayName ?? profile.whatsAppAccountDisplayName;
    group.whatsAppAccountWid = group.whatsAppAccountWid ?? profile.whatsAppAccountWid;
    group.whatsAppSessionDisplayName = group.whatsAppSessionDisplayName ?? profile.whatsAppSessionDisplayName;
    group.wid = group.wid ?? profile.whatsAppSessionWid;
    group.state = group.state ?? profile.whatsAppSessionState;
    group.lastReadyAt = latestTimestamp(group.lastReadyAt, profile.whatsAppSessionLastReadyAt);
    group.profileCount += 1;
    group.runningProfiles += profile.bot.running ? 1 : 0;
    group.enabledProfiles += profile.settings.enableWhatsappRuntime ? 1 : 0;
    group.profiles.push(profile);
    groups.set(groupId, group);
  }
  return [...groups.values()];
}

function latestTimestamp(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return right > left ? right : left;
}

function routeLabel(route: WhatsAppAccountRouteState): string {
  if (route.kind === 'DEFAULT') {
    return `default route to ${route.botProfileDisplayName ?? route.botProfileId}`;
  }
  return `${route.kind.toLowerCase()} ${route.matchValue} to ${route.botProfileDisplayName ?? route.botProfileId}`;
}

function isStaleLinkSession(session: WhatsAppSessionLinkState['session']): boolean {
  if (!session || session.active) return false;
  return ['STARTING', 'QR_WAITING', 'PAIRING_CODE_WAITING', 'UNLINKING', 'DISCONNECTED'].includes(session.state);
}

function nextAvailablePort(profiles: BotProfileState[]): number {
  return nextAvailablePorts(profiles, 1)[0] ?? 3200;
}

function nextAvailablePorts(profiles: BotProfileState[], count: number, startPort = 3200): number[] {
  const used = new Set(profiles.map((profile) => profile.appPort));
  const ports: number[] = [];
  for (let port = Math.max(1, startPort); port <= 65535 && ports.length < count; port++) {
    if (!used.has(port)) {
      ports.push(port);
    }
  }
  return ports;
}
